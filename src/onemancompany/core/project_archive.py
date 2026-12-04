"""Project Archive — project record and workspace system.

Named projects with multiple iterations:
  projects/{slug}/project.yaml              — project metadata
  projects/{slug}/iterations/iter_NNN.yaml  — per-iteration metadata
  projects/{slug}/iterations/iter_NNN/      — per-iteration directory
  projects/{slug}/iterations/iter_NNN/workspace/  — per-iteration workspace

Employees can save artifacts to their project workspace via save_project_file().
"""
from __future__ import annotations

import os
import re
import shutil
import subprocess
import threading
import time
import uuid
from datetime import datetime
from pathlib import Path

import yaml
from loguru import logger

from onemancompany.core.config import (
    NODES_DIR_NAME,
    PRODUCT_WORKTREE_DIR_NAME,
    PRODUCTS_DIR,
    PROJECT_YAML_FILENAME,
    PROJECTS_DIR,
    TASK_TREE_FILENAME,
    TL_FIELD_ACTION,
    TL_FIELD_DETAIL,
    open_utf,
    TL_FIELD_EMPLOYEE_ID,
    TL_FIELD_TIME,
    write_text_utf,
)

ITERATIONS_DIR_NAME = "iterations"

# Project YAML schema field keys
PA_TIMELINE = "timeline"
PA_CURRENT_OWNER = "current_owner"
PA_PARTICIPANTS = "participants"
PA_STATUS = "status"
PA_COMPLETED_AT = "completed_at"
PA_OUTPUT = "output"
PA_COST = "cost"
PA_BREAKDOWN = "breakdown"
PA_TOKEN_USAGE = "token_usage"

# Internal infrastructure files excluded from user-facing document listing
_INTERNAL_FILE_NAMES = frozenset({PROJECT_YAML_FILENAME, TASK_TREE_FILENAME})
_INTERNAL_DIR_NAMES = frozenset({NODES_DIR_NAME})
# Heavy dependency/build directories to skip during file listing (prevents CPU hang)
_SKIP_DIR_NAMES = frozenset({
    "node_modules", ".git", "__pycache__", ".venv", "venv",
    ".next", ".nuxt", "dist", "build", ".cache", ".parcel-cache",
    ".turbo", ".svelte-kit", "coverage", ".pytest_cache",
})

# Project / iteration status strings (NOT TaskPhase — project-level lifecycle)
PROJECT_STATUS_ACTIVE = "active"
PROJECT_STATUS_ARCHIVED = "archived"
# 「关闭工作区」：代码和全部记录都留在磁盘，只是从公司界面（左侧项目区、
# 项目墙、CEO 会话列表）里暂时消失，随时可以 reopen。与 archived 的区别是
# close 不做任何清理（archived 会顺手删掉产品 worktree），且一定可逆。
PROJECT_STATUS_CLOSED = "closed"
ITER_STATUS_IN_PROGRESS = "in_progress"
ITER_STATUS_COMPLETED = "completed"
ITER_STATUS_FAILED = "failed"
ITER_STATUS_CANCELLED = "cancelled"
ITER_STATUS_PENDING_CONFIRMATION = "pending_confirmation"

# Per-project write locks to prevent concurrent YAML corruption
_project_locks: dict[str, threading.Lock] = {}
_locks_lock = threading.Lock()

# Regex to detect iteration IDs
_ITER_RE = re.compile(r"^iter_\d{3,}$")


def _get_project_lock(project_id: str) -> threading.Lock:
    with _locks_lock:
        if project_id not in _project_locks:
            _project_locks[project_id] = threading.Lock()
        return _project_locks[project_id]


# ---------------------------------------------------------------------------
# 列表缓存
#
# list_projects() 每次要把每个项目的 project.yaml、每个 iteration 的 yaml 都读
# 一遍，还要数一次文件。19 个项目在机械盘/网络盘上要 1~2 秒，而前端首屏会
# 连着打 /api/bootstrap + /api/projects/named + /api/projects/closed 三个接口
# ——等于同一份数据算三遍，用户看到的就是"卡住不动"。
#
# 这里加一层"过期先给旧数据、后台静默刷新"的缓存（stale-while-revalidate）：
# 命中时零 IO；过期时立刻把上一份快照返回给调用方，同时在后台线程重扫，
# 谁都不用等扫盘。写操作主动清缓存，所以应用内关闭/恢复项目是立刻生效的。
# ---------------------------------------------------------------------------
_LIST_CACHE_TTL_SECONDS = 10.0
_list_cache_lock = threading.Lock()
# 单飞锁：前端首屏会同时打 bootstrap / named / closed 三个接口，
# 缓存没命中时不能让三个线程各扫一遍盘。谁先拿到这把锁谁扫，其余等结果。
_scan_lock = threading.Lock()
# (timestamp, projects) — projects 为不可变快照，对外返回副本
_list_cache: tuple[float, list[dict]] | None = None
# 后台刷新是否在进行中（防止每次请求都起一个新线程）
_refresh_inflight = threading.Lock()
# project_id -> (目录 mtime, 文件数)
_file_count_cache: dict[str, tuple[float, int]] = {}
# ripgrep 是否可用。Windows 上没装 rg 时 subprocess 会抛 FileNotFoundError，
# 每个项目都试一次就是十几个无谓的进程创建（~90ms/次）。
_rg_available: bool | None = None


def invalidate_project_list_cache() -> None:
    """项目数据发生写入后清缓存，让下一次读取重新落盘扫描。"""
    global _list_cache
    with _list_cache_lock:
        _list_cache = None


def _refresh_in_background() -> None:
    """缓存过期时在后台重扫一次，不阻塞当前请求。"""
    if not _refresh_inflight.acquire(blocking=False):
        return  # 已经有一个在扫了

    def _work() -> None:
        try:
            with _scan_lock:
                projects = _scan_projects()
            with _list_cache_lock:
                _list_cache = (time.monotonic(), [dict(p) for p in projects])
        except Exception as exc:  # 后台刷新失败不影响已有快照
            logger.debug("[list_projects] background refresh failed: {}", exc)
        finally:
            _refresh_inflight.release()

    threading.Thread(target=_work, name="project-list-refresh", daemon=True).start()


def _rebase_project_dir(stored_path: str) -> Path:
    """Rebase a stored absolute project_dir onto the current PROJECTS_DIR.

    Iteration YAML files store absolute paths from whichever machine created
    them (e.g. /Users/yuzhengxu/projects/OneManCompany/company/business/projects/...).
    When running on a different machine, these paths don't exist.  This helper
    extracts the relative portion after 'company/business/projects/' and
    re-anchors it under the current PROJECTS_DIR.

    If the path is already under PROJECTS_DIR, it is returned as-is.
    If the marker is not found, the original path is returned as-is.
    """
    p = Path(stored_path)
    # Already local — nothing to do
    try:
        p.relative_to(PROJECTS_DIR)
        return p
    except ValueError:
        logger.debug("Path {} not under PROJECTS_DIR, attempting rebase", p)
    # Try to find the 'company/business/projects' marker and rebase
    parts = p.parts
    for i, part in enumerate(parts):
        if (
            part == "company"
            and i + 2 < len(parts)
            and parts[i + 1] == "business"
            and parts[i + 2] == "projects"
        ):
            relative = Path(*parts[i + 3 :])
            return PROJECTS_DIR / relative
    # No marker found — return as-is (caller should handle non-existence)
    return p



def _slugify(name: str, max_len: int = 60) -> str:
    """Convert a project name to a filesystem-safe slug (capped at max_len chars)."""
    slug = re.sub(r"[^\w\s-]", "", name.lower().strip())
    slug = re.sub(r"[\s_]+", "-", slug)
    slug = slug.strip("-")
    if len(slug) > max_len:
        slug = slug[:max_len].rstrip("-")
    return slug or f"project-{uuid.uuid4().hex[:6]}"


def _is_iteration(pid: str) -> bool:
    """Check if pid is an iteration ID, either bare (iter_002) or qualified (slug/iter_002)."""
    if bool(_ITER_RE.match(pid)):
        return True
    # Qualified format: "slug/iter_NNN"
    if "/" in pid:
        _, _, iter_part = pid.rpartition("/")
        return bool(_ITER_RE.match(iter_part))
    return False


def _split_qualified_iter(pid: str) -> tuple[str, str]:
    """Split a possibly-qualified iteration ID into (slug, iter_id).

    "first-game/iter_002" -> ("first-game", "iter_002")
    "iter_002"            -> ("", "iter_002")
    """
    if "/" in pid:
        slug, _, iter_id = pid.rpartition("/")
        if _ITER_RE.match(iter_id):
            return slug, iter_id
    return "", pid


def _find_project_for_iteration(iter_id: str) -> str | None:
    """Find which named project owns this iteration.

    Supports qualified IDs like "first-game/iter_002" for exact matching,
    and bare IDs like "iter_002" with directory scan (legacy fallback).
    """
    # Fast path: qualified iteration ID with embedded slug
    slug, bare_id = _split_qualified_iter(iter_id)
    if slug:
        # Verify it exists
        iter_path = PROJECTS_DIR / slug / ITERATIONS_DIR_NAME / f"{bare_id}.yaml"
        if iter_path.exists():  # pragma: no cover
            return slug  # pragma: no cover
        # Slug was given but file doesn't exist — still return slug  # pragma: no cover
        # so we don't accidentally match a different project
        return slug  # pragma: no cover

    # Legacy: scan all projects (may be ambiguous)
    PROJECTS_DIR.mkdir(parents=True, exist_ok=True)
    for d in PROJECTS_DIR.iterdir():
        if not d.is_dir():
            continue
        iter_path = d / ITERATIONS_DIR_NAME / f"{bare_id}.yaml"
        if iter_path.exists():
            return d.name
    return None


def _resolve_and_load(pid: str) -> tuple[str, dict | None, str]:
    """Resolve a pid and load the right document.

    Returns (version, doc, resolved_key) where:
      version = "v2"
      doc = the loaded YAML dict (iteration yaml for v2)
      resolved_key = "project_slug/iter_id" as a tuple marker
    """
    if _is_iteration(pid):
        slug = _find_project_for_iteration(pid)
        _, bare_id = _split_qualified_iter(pid)
        if slug:
            doc = load_iteration(slug, bare_id)
            return ("v2", doc, f"{slug}/{bare_id}")
        return ("v2", None, "")

    # Assume it's a project slug — load latest iteration or project itself
    proj = load_named_project(pid)
    if proj:
        iters = proj.get(ITERATIONS_DIR_NAME, [])
        if iters:
            latest = iters[-1]
            doc = load_iteration(pid, latest)
            return ("v2", doc, f"{pid}/{latest}")
        return ("v2", proj, pid)
    return ("v2", None, "")


def _save_resolved(version: str, resolved_key: str, doc: dict) -> None:
    """Save doc back based on resolved version and key."""
    # resolved_key = "slug/iter_id"
    parts = resolved_key.split("/", 1)
    if len(parts) == 2:
        _save_iteration(parts[0], parts[1], doc)


# ─────────────────────────────────────────────
# v2 Named Project CRUD
# ─────────────────────────────────────────────

def _auto_project_name(task: str) -> str:
    """Fallback: derive a project name by truncating the task description."""
    first_line = task.strip().split("\n")[0].strip()
    if len(first_line) <= 50:
        return first_line or "Untitled Project"
    truncated = first_line[:50].rsplit(" ", 1)[0]
    return truncated or first_line[:50]


async def _llm_project_name(task: str) -> str:
    """Use the default LLM to generate a concise project name (2-6 words)."""
    try:
        from langchain_core.messages import HumanMessage, SystemMessage

        from onemancompany.agents.base import make_llm, tracked_ainvoke

        llm = make_llm(temperature=0)
        result = await tracked_ainvoke(
            llm,
            [
                SystemMessage(content=(
                    # [中文] 命名助手是一个独立的小调用，不走员工的 prompt 体系，
                    # 所以语言约束必须在这里单独写一遍。
                    "你是项目命名助手。"
                    "根据 CEO 的任务描述，生成一个 2-6 个词的简洁项目名。"
                    "**必须使用简体中文**（技术专有名词如 API、Docker 可保留原文）。"
                    "只返回项目名本身，不要引号、不要标点、不要任何解释。"
                )),
                HumanMessage(content=task[:500]),
            ],
            category="overhead",
        )
        name = result.content.strip().strip('"\'')
        if 1 < len(name) <= 60:
            return name
    except Exception as exc:
        logger.debug("LLM project naming failed, using fallback: {}", exc)
    return _auto_project_name(task)


async def async_create_project_from_task(
    task: str,
    routed_to: str = "pending",
    participants: list[str] | None = None,
    product_id: str = "",
) -> tuple[str, str]:
    """Create a named project + first iteration, non-blocking.

    Creates the project immediately with a truncation-based fallback name,
    then spawns a background task to generate a better LLM name and update
    the project asynchronously.

    Returns (project_id, iteration_id).
    """
    # Immediate: create project with fallback name so it appears instantly
    fallback_name = _auto_project_name(task)
    project_id = create_named_project(fallback_name, product_id=product_id)
    iter_id = create_iteration(project_id, task, routed_to)

    # Background: generate LLM name and update when ready
    from onemancompany.core.async_utils import spawn_background

    async def _rename_when_ready() -> None:  # pragma: no cover
        import asyncio as _aio  # pragma: no cover
        try:  # pragma: no cover
            llm_name = await _aio.wait_for(_llm_project_name(task), timeout=30.0)  # pragma: no cover
        except _aio.TimeoutError:  # pragma: no cover
            logger.warning("LLM project naming timed out for {}, keeping fallback", project_id)  # pragma: no cover
            return  # pragma: no cover
        if llm_name and llm_name != fallback_name:  # pragma: no cover
            update_project_name(project_id, llm_name)  # pragma: no cover
            logger.info("Project {} renamed: '{}' → '{}'", project_id, fallback_name, llm_name)  # pragma: no cover
            # Notify frontend via store dirty so next sync tick picks it up
            from onemancompany.core.config import DirtyCategory  # pragma: no cover
            from onemancompany.core.store import mark_dirty  # pragma: no cover
            mark_dirty(DirtyCategory.PROJECTS)  # pragma: no cover

    spawn_background(_rename_when_ready())
    return project_id, iter_id


def update_project_name(project_id: str, new_name: str) -> None:
    """Update the display name of an existing named project."""
    path = PROJECTS_DIR / project_id / PROJECT_YAML_FILENAME
    lock = _get_project_lock(project_id)
    with lock:
        if not path.exists():
            return
        with open_utf(path) as f:
            doc = yaml.safe_load(f) or {}
        doc["name"] = new_name
        with open_utf(path, "w") as f:
            yaml.dump(doc, f, allow_unicode=True, default_flow_style=False)


def create_project_from_task(task: str, routed_to: str = "pending",
                             participants: list[str] | None = None,
                             product_id: str = "") -> tuple[str, str]:
    """Sync fallback: create project with truncation-based name.

    Returns (project_id, iteration_id).
    """
    name = _auto_project_name(task)
    project_id = create_named_project(name, product_id=product_id)
    iter_id = create_iteration(project_id, task, routed_to)
    return project_id, iter_id


def _setup_product_worktree(project_id: str, product_id: str) -> None:
    """Create/reuse a product workspace and add a worktree for this project."""
    from onemancompany.core.product import find_slug_by_product_id, load_product, update_product
    from onemancompany.core.product_workspace import init_workspace, add_worktree

    product_slug = find_slug_by_product_id(product_id)
    if not product_slug:
        logger.warning("[PROJECT] product_id={} not found, skipping worktree setup", product_id)
        return

    product = load_product(product_slug)
    workspace_dir = PRODUCTS_DIR / product_slug / "workspace"

    if not product.get("workspace_initialized"):
        init_workspace(workspace_dir)
        update_product(product_slug, workspace_initialized=True)

    worktree_path = PROJECTS_DIR / project_id / PRODUCT_WORKTREE_DIR_NAME
    add_worktree(workspace_dir, worktree_path, project_id)


def _cleanup_product_worktree(project_id: str, proj_doc: dict) -> None:
    """Remove the product worktree for an archived project."""
    product_id = proj_doc.get("product_id", "")
    if not product_id:
        return

    from onemancompany.core.product import find_slug_by_product_id
    from onemancompany.core.product_workspace import remove_worktree

    product_slug = find_slug_by_product_id(product_id)
    if not product_slug:
        logger.debug("[PROJECT] product_id={} not found during worktree cleanup", product_id)
        return

    workspace_dir = PRODUCTS_DIR / product_slug / "workspace"
    worktree_path = PROJECTS_DIR / project_id / PRODUCT_WORKTREE_DIR_NAME
    remove_worktree(workspace_dir, worktree_path, project_id)


def create_named_project(name: str, *, product_id: str = "") -> str:
    """Create a persistent named project. Returns the project_id (UUID-based)."""
    slug = uuid.uuid4().hex[:12]
    # Extremely unlikely collision — append counter
    counter = 1
    while (PROJECTS_DIR / slug).exists():
        slug = f"{uuid.uuid4().hex[:12]}_{counter}"
        counter += 1

    proj_dir = PROJECTS_DIR / slug
    proj_dir.mkdir(parents=True, exist_ok=True)
    (proj_dir / ITERATIONS_DIR_NAME).mkdir(exist_ok=True)

    doc = {
        "project_id": slug,
        "name": name,
        "product_id": product_id,
        "status": PROJECT_STATUS_ACTIVE,
        "created_at": datetime.now().isoformat(),
        "archived_at": None,
        "team": [],
        ITERATIONS_DIR_NAME: [],
    }
    path = proj_dir / PROJECT_YAML_FILENAME
    lock = _get_project_lock(slug)
    with lock, open_utf(path, "w") as f:
        yaml.dump(doc, f, allow_unicode=True, default_flow_style=False)

    if product_id:
        _setup_product_worktree(slug, product_id)

    invalidate_project_list_cache()
    return slug


def create_iteration(project_id: str, task: str, routed_to: str) -> str:
    """Create a new iteration under an existing named project. Returns iteration_id."""
    proj = load_named_project(project_id)
    if not proj:
        raise ValueError(f"Project '{project_id}' not found")

    existing = proj.get(ITERATIONS_DIR_NAME, [])
    iter_num = len(existing) + 1
    iter_id = f"iter_{iter_num:03d}"

    iterations_dir = PROJECTS_DIR / project_id / ITERATIONS_DIR_NAME
    iterations_dir.mkdir(parents=True, exist_ok=True)

    # --- per-iteration directory ---
    # Determine previous iteration's directory to copy files from
    prev_iter: Path | None = None
    if existing:
        prev_iter_id = existing[-1]
        prev_doc = load_iteration(project_id, prev_iter_id)
        if prev_doc and prev_doc.get("project_dir"):
            prev_iter = _rebase_project_dir(prev_doc["project_dir"])

    # Create the new iteration directory
    iter_dir = iterations_dir / iter_id
    iter_dir.mkdir(parents=True, exist_ok=True)

    # Copy user files from previous iteration (skip infrastructure)
    if prev_iter is not None and prev_iter.is_dir():
        for item in prev_iter.iterdir():
            if _is_internal_file(item.name) or item.name in _INTERNAL_DIR_NAMES:
                continue
            # 过程记录（事件流 / checkpoint）属于上一轮，不能带进新迭代：
            # 带上会让新任务继承旧任务的 seq、节点与恢复点，回放就串了。
            # 只跳过带 events.jsonl 的 runtime 目录，用户自己的同名目录照常复制。
            if item.is_dir() and item.name == "runtime" and (item / "events.jsonl").exists():
                continue
            dest = iter_dir / item.name
            if item.is_dir():
                shutil.copytree(item, dest, dirs_exist_ok=True)
            else:
                shutil.copy2(item, dest)

    doc = {
        "iteration_id": iter_id,
        "project_id": project_id,
        "task": task,
        "status": ITER_STATUS_IN_PROGRESS,
        "routed_to": routed_to,
        PA_CURRENT_OWNER: routed_to.lower() if routed_to else "",
        "created_at": datetime.now().isoformat(),
        "completed_at": None,
        PA_TIMELINE: [],
        "output": None,
        "acceptance_criteria": [],
        "responsible_officer": "",
        "dispatches": [],
        "acceptance_result": None,
        "ea_review_result": None,
        PA_COST: {
            "budget_estimate_usd": 0.0,
            "actual_cost_usd": 0.0,
            PA_TOKEN_USAGE: {"input": 0, "output": 0, "total": 0},
            PA_BREAKDOWN: [],
        },
        "project_dir": str(iter_dir),
    }
    _save_iteration(project_id, iter_id, doc)

    # Update project.yaml iterations list
    proj[ITERATIONS_DIR_NAME] = existing + [iter_id]
    path = PROJECTS_DIR / project_id / PROJECT_YAML_FILENAME
    lock = _get_project_lock(project_id)
    with lock, open_utf(path, "w") as f:
        yaml.dump(proj, f, allow_unicode=True, default_flow_style=False)

    # Trigger 1: dispatch → in_progress — notify sync tick
    from onemancompany.core.config import DirtyCategory
    from onemancompany.core.store import mark_dirty
    mark_dirty(DirtyCategory.PROJECTS)

    return iter_id


def load_iteration(project_id: str, iteration_id: str) -> dict | None:
    """Load an iteration YAML."""
    path = PROJECTS_DIR / project_id / ITERATIONS_DIR_NAME / f"{iteration_id}.yaml"
    if not path.exists():
        return None
    lock_key = f"{project_id}/{iteration_id}"
    lock = _get_project_lock(lock_key)
    with lock, open_utf(path) as f:
        return yaml.safe_load(f) or {}


def _save_iteration(project_id: str, iteration_id: str, doc: dict) -> None:
    """Save an iteration YAML."""
    iter_dir = PROJECTS_DIR / project_id / ITERATIONS_DIR_NAME
    iter_dir.mkdir(parents=True, exist_ok=True)
    path = iter_dir / f"{iteration_id}.yaml"
    lock_key = f"{project_id}/{iteration_id}"
    lock = _get_project_lock(lock_key)
    with lock, open_utf(path, "w") as f:
        yaml.dump(doc, f, allow_unicode=True, default_flow_style=False)
    invalidate_project_list_cache()


def load_named_project(project_id: str) -> dict | None:
    """Load a named project's project.yaml."""
    path = PROJECTS_DIR / project_id / PROJECT_YAML_FILENAME
    if not path.exists():
        return None
    lock = _get_project_lock(project_id)
    with lock, open_utf(path) as f:
        doc = yaml.safe_load(f) or {}
    # Distinguish v2 by checking for 'iterations' key
    if ITERATIONS_DIR_NAME not in doc:
        return None
    return doc


def list_named_projects() -> list[dict]:
    """List all v2 named projects (summary)."""
    PROJECTS_DIR.mkdir(parents=True, exist_ok=True)
    projects = []
    for d in sorted(PROJECTS_DIR.iterdir(), reverse=True):
        if not d.is_dir():
            continue
        yaml_path = d / PROJECT_YAML_FILENAME
        if not yaml_path.exists():
            continue
        try:
            with open_utf(yaml_path) as fh:
                doc = yaml.safe_load(fh) or {}
        except Exception as _e:
            logger.warning("Failed to load {}: {}", yaml_path, _e)
            continue
        # Only v2 projects have 'iterations' key
        if ITERATIONS_DIR_NAME not in doc:
            continue
        iterations = doc.get(ITERATIONS_DIR_NAME, [])
        projects.append({
            "project_id": doc.get("project_id", d.name),
            "name": doc.get("name", d.name),
            "status": doc.get("status", PROJECT_STATUS_ACTIVE),
            "created_at": doc.get("created_at", ""),
            "archived_at": doc.get("archived_at"),
            "iteration_count": len(iterations),
            "iterations": iterations,
        })
    return projects


def archive_project(project_id: str) -> None:
    """Mark a named project as archived and close its conversation."""
    proj = load_named_project(project_id)
    if not proj:
        return
    proj["status"] = PROJECT_STATUS_ARCHIVED
    proj["archived_at"] = datetime.now().isoformat()
    path = PROJECTS_DIR / project_id / PROJECT_YAML_FILENAME
    lock = _get_project_lock(project_id)
    with lock, open_utf(path, "w") as f:
        yaml.dump(proj, f, allow_unicode=True, default_flow_style=False)

    _cleanup_product_worktree(project_id, proj)
    invalidate_project_list_cache()

    # Close project conversation so it disappears from CEO console
    try:
        from onemancompany.core.conversation import get_conversation_service
        from onemancompany.core.models import ConversationType
        service = get_conversation_service()
        for conv in service.list_by_phase(type=ConversationType.PROJECT.value):
            conv_pid = (conv.project_id or "").split("/")[0]
            if conv_pid == project_id:
                import asyncio
                try:
                    loop = asyncio.get_running_loop()
                    loop.create_task(service.close(conv.id))
                except RuntimeError:
                    logger.debug("[archive] No event loop for async close of conv {}", conv.id)
                logger.debug("[archive] Closed conversation {} for project {}", conv.id, project_id)
    except Exception as e:
        logger.debug("[archive] Could not close conversation for {}: {}", project_id, e)


def close_workspace(project_id: str) -> dict | None:
    """关闭工作区：代码与全部记录保留，只让它从公司界面上消失。

    与 :func:`archive_project` 的关键区别——**这里绝不做任何清理**：
    - 不碰 iteration.project_dir / imported_from 指向的源码目录；
    - 不删产品 worktree（archived 会删，等于把代码弄丢）；
    - 不删会话文件，只由调用方把会话标成 closed（可 reopen）。

    返回更新后的 project 文档；项目不存在时返回 None。
    """
    proj = load_named_project(project_id)
    if not proj:
        return None
    proj["status"] = PROJECT_STATUS_CLOSED
    proj["closed_at"] = datetime.now().isoformat()
    path = PROJECTS_DIR / project_id / PROJECT_YAML_FILENAME
    lock = _get_project_lock(project_id)
    with lock, open_utf(path, "w") as f:
        yaml.dump(proj, f, allow_unicode=True, default_flow_style=False)
    logger.info("[close] 已关闭工作区 {}（代码与记录全部保留）", project_id)
    invalidate_project_list_cache()
    return proj


def reopen_workspace(project_id: str) -> dict | None:
    """重新打开一个已关闭（或历史归档）的工作区。幂等。"""
    proj = load_named_project(project_id)
    if not proj:
        return None
    proj["status"] = PROJECT_STATUS_ACTIVE
    proj.pop("closed_at", None)
    proj.pop("archived_at", None)
    path = PROJECTS_DIR / project_id / PROJECT_YAML_FILENAME
    lock = _get_project_lock(project_id)
    with lock, open_utf(path, "w") as f:
        yaml.dump(proj, f, allow_unicode=True, default_flow_style=False)
    logger.info("[close] 已重新打开工作区 {}", project_id)
    invalidate_project_list_cache()
    return proj


def list_closed_projects() -> list[dict]:
    """已关闭 / 已归档的工作区，供「已关闭」面板恢复。"""
    return [
        p for p in list_projects()
        if p.get("status") in (PROJECT_STATUS_CLOSED, PROJECT_STATUS_ARCHIVED)
    ]


def get_project_workspace(project_id: str) -> str:
    """Alias for get_project_dir — workspace IS the iteration directory."""
    return get_project_dir(project_id)


# ─────────────────────────────────────────────
# Public API
# ─────────────────────────────────────────────

def append_action(project_id: str, employee_id: str, action: str, detail: str = "") -> None:
    """Append an action entry to the project timeline and update current_owner."""
    version, doc, key = _resolve_and_load(project_id)
    if not doc:
        return
    doc.setdefault(PA_TIMELINE, []).append({
        TL_FIELD_TIME: datetime.now().isoformat(),
        TL_FIELD_EMPLOYEE_ID: employee_id,
        TL_FIELD_ACTION: action,
        TL_FIELD_DETAIL: detail,
    })
    if employee_id:
        doc[PA_CURRENT_OWNER] = employee_id
    _save_resolved(version, key, doc)


def complete_project(project_id: str, output: str = "") -> None:
    """Mark a project/iteration as completed."""
    version, doc, key = _resolve_and_load(project_id)
    if not doc:
        return
    doc["status"] = ITER_STATUS_COMPLETED
    doc["completed_at"] = datetime.now().isoformat()
    doc["output"] = output
    doc[PA_CURRENT_OWNER] = ""

    actual_contributors = {
        entry[TL_FIELD_EMPLOYEE_ID]
        for entry in doc.get(PA_TIMELINE, [])
        if entry.get(TL_FIELD_EMPLOYEE_ID)
    }
    if actual_contributors:
        doc[PA_PARTICIPANTS] = [
            pid for pid in doc.get(PA_PARTICIPANTS, [])
            if pid in actual_contributors
        ]

    _save_resolved(version, key, doc)
    # Signal sync tick that task queue changed
    from onemancompany.core.config import DirtyCategory
    from onemancompany.core.store import mark_dirty
    mark_dirty(DirtyCategory.PROJECTS)


def update_project_status(project_id: str, status: str, **extra) -> None:
    """Update status (and optional extra fields) on a project/iteration via resolve."""
    version, doc, key = _resolve_and_load(project_id)
    if not doc:  # pragma: no cover
        logger.debug("[update_project_status] No doc found for {}", project_id)  # pragma: no cover
        return  # pragma: no cover
    doc["status"] = status  # pragma: no cover — integration path through _resolve_and_load
    doc.update(extra)  # pragma: no cover
    _save_resolved(version, key, doc)  # pragma: no cover


def load_project(project_id: str) -> dict | None:
    """Load a project or iteration record."""
    version, doc, _key = _resolve_and_load(project_id)
    return doc


def _resolve_project_path(project_id: str) -> Path:
    """Resolve the project/iteration directory for any project identifier.

    Supports qualified iteration IDs like "first-game/iter_002".
    """
    return Path(get_project_dir(project_id))


def get_project_dir(project_id: str) -> str:
    """Return the absolute path of a project's iteration directory.

    All files (task_tree.yaml, nodes/, user documents) live here.
    """
    from urllib.parse import unquote
    project_id = unquote(project_id)
    if _is_iteration(project_id):
        slug = _find_project_for_iteration(project_id)
        _, bare_id = _split_qualified_iter(project_id)
        if slug:
            iter_doc = load_iteration(slug, bare_id)
            if iter_doc and iter_doc.get("project_dir"):
                d = _rebase_project_dir(iter_doc["project_dir"])
                d.mkdir(parents=True, exist_ok=True)
                return str(d)
            # Fallback
            d = PROJECTS_DIR / slug / ITERATIONS_DIR_NAME / bare_id
            d.mkdir(parents=True, exist_ok=True)
            return str(d)

    # Project slug — resolve to latest iteration dir
    proj = load_named_project(project_id)
    if proj:
        iters = proj.get(ITERATIONS_DIR_NAME, [])
        if iters:
            latest_doc = load_iteration(project_id, iters[-1])
            if latest_doc and latest_doc.get("project_dir"):
                d = _rebase_project_dir(latest_doc["project_dir"])
                d.mkdir(parents=True, exist_ok=True)
                return str(d)
    # Fallback
    d = PROJECTS_DIR / project_id
    d.mkdir(parents=True, exist_ok=True)
    return str(d)


def save_project_file(project_id: str, filename: str, content: str | bytes) -> dict:
    """Save a file into the project workspace directory."""
    project_dir = _resolve_project_path(project_id)
    project_dir.mkdir(parents=True, exist_ok=True)

    file_path = project_dir / filename

    # Security: ensure the resolved path stays within the project directory
    resolved = file_path.resolve()
    if not str(resolved).startswith(str(project_dir.resolve())):
        return {"status": "error", "message": f"Path escapes project directory: {filename}"}

    file_path.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(content, bytes):
        file_path.write_bytes(content)
    else:
        write_text_utf(file_path, content)

    return {"status": "ok", "path": str(file_path), "relative": filename}


def _is_internal_file(name: str) -> bool:
    """Check if a filename is internal infrastructure (task tree archive etc.)."""
    if name in _INTERNAL_FILE_NAMES:
        return True
    # Archived task trees: task_tree_iter_NNN.yaml
    if name.startswith("task_tree_iter_") and name.endswith(".yaml"):
        return True
    return False


_LIST_FILES_LIMIT = 5000


def list_project_files(project_id: str, limit: int = _LIST_FILES_LIMIT) -> list[str]:
    """List user-facing files in a project workspace using ripgrep.

    Uses `rg --files` which respects .gitignore automatically, skipping
    node_modules and other heavy directories without manual exclusion lists.
    Falls back to os.walk if ripgrep is not available.

    Excludes internal infrastructure files (project.yaml, task trees, node content).
    """
    project_dir = _resolve_project_path(project_id)
    logger.debug("[list_project_files] project_id={} → workspace={}", project_id, project_dir)

    if not project_dir.exists():
        logger.debug("[list_project_files] workspace does not exist")
        return []

    files = _list_files_ripgrep(project_dir, limit)
    if files is None:
        files = _list_files_walk(project_dir, limit, project_id)

    # Filter internal files
    result = [f for f in files if not _is_internal_file(Path(f).name)
              and not any(part in _INTERNAL_DIR_NAMES for part in Path(f).parts)]
    result.sort()
    logger.debug("[list_project_files] found {} files", len(result))
    return result


def _list_files_ripgrep(project_dir: Path, limit: int) -> list[str] | None:
    """List files using ripgrep (respects .gitignore). Returns None if rg unavailable."""
    global _rg_available
    if _rg_available is False:
        # 已经确认没装 rg，别再为每个项目 spawn 一次注定失败的进程。
        return None
    try:
        cmd = ["rg", "--files", "--sort=modified", "--hidden"]
        # Explicitly exclude heavy dirs regardless of .gitignore presence
        for d in _SKIP_DIR_NAMES:
            cmd.extend(["--glob", f"!{d}/"])
        logger.debug("[list_project_files] using ripgrep")
        result = subprocess.run(
            cmd,
            cwd=str(project_dir),
            # [Windows] 不用 text=True：中文路径下 rg 输出可能不是 UTF-8，
            # 强制解码会抛异常。用 bytes + 容错解码。
            capture_output=True, timeout=10,
        )
        if result.returncode not in (0, 1):  # 1 = no files found  # pragma: no cover
            return None  # pragma: no cover
        _rg_available = True
        _out = (result.stdout or b"").decode("utf-8", errors="replace")
        lines = [l for l in _out.splitlines() if l.strip()]
        if len(lines) > limit:  # pragma: no cover
            logger.warning("[list_project_files] rg returned {} files, truncating to {}", len(lines), limit)  # pragma: no cover
            lines = lines[:limit]  # pragma: no cover
        return lines
    except FileNotFoundError as e:  # pragma: no cover
        # 只记一次，之后所有项目都走 os.walk
        _rg_available = False
        logger.debug("[list_project_files] ripgrep not installed, using os.walk: {}", e)
        return None  # pragma: no cover
    except subprocess.TimeoutExpired as e:  # pragma: no cover
        logger.debug("[list_project_files] ripgrep timed out: {}", e)  # pragma: no cover
        return None  # pragma: no cover


def _list_files_walk(project_dir: Path, limit: int, project_id: str) -> list[str]:
    """Fallback: list files using os.walk with directory pruning."""
    logger.debug("[list_project_files] falling back to os.walk")
    files = []
    skip_dirs = _INTERNAL_DIR_NAMES | _SKIP_DIR_NAMES
    for dirpath, dirnames, filenames in os.walk(project_dir):
        dirnames[:] = [d for d in dirnames if d not in skip_dirs]
        for fname in filenames:
            rel = Path(dirpath, fname).relative_to(project_dir)
            files.append(str(rel))
            if len(files) >= limit:
                logger.warning("[list_project_files] hit {} file cap for {}, truncating", limit, project_id)
                return files
    return files


def _safe_file_count(project_id: str) -> int:
    """Return file count for a project, returning 0 on any error.

    按项目目录的 mtime 缓存：目录里增删文件会刷新 mtime，没动静就直接用上次
    的数字，避免每次刷新列表都把整个工作区重新枚举一遍。
    """
    try:
        root = _resolve_project_path(project_id)
        try:
            mtime = root.stat().st_mtime
        except OSError:
            return 0

        cached = _file_count_cache.get(project_id)
        if cached is not None and cached[0] == mtime:
            return cached[1]

        count = len(list_project_files(project_id))
        _file_count_cache[project_id] = (mtime, count)
        return count
    except Exception as e:
        logger.debug("[_safe_file_count] failed for {}: {}", project_id, e)
        return 0


def list_projects() -> list[dict]:
    """List all projects (v2 summary).

    10 秒 TTL + 过期后台刷新（stale-while-revalidate）：命中零 IO，过期也不会
    让调用方等扫盘。写操作会通过 invalidate_project_list_cache() 主动清缓存，
    所以应用内关闭/恢复工作区是立刻生效的；TTL 只兜住"目录在外部被改"。
    返回的是副本，调用方可以安全修改（原来就有人 pop 字段）。
    """
    global _list_cache

    with _list_cache_lock:
        cached = _list_cache
        if cached is not None and time.monotonic() - cached[0] < _LIST_CACHE_TTL_SECONDS:
            return [dict(p) for p in cached[1]]

    # 缓存过期：先把上一份快照给出去，再让后台线程去重扫。
    # 扫盘在这一步可能要好几秒（磁盘被后台任务占用时实测 7.5s），
    # 让接口等它就是"打开页面转圈"的根源。
    if cached is not None:
        _refresh_in_background()
        return [dict(p) for p in cached[1]]

    # 完全没缓存（首次请求，或刚被写操作清掉）——这时必须同步扫，
    # 否则返回空列表会让前端以为项目都没了。
    with _scan_lock:
        # 等锁期间别人可能已经扫完并写进缓存了，再确认一次
        with _list_cache_lock:
            cached = _list_cache
            if cached is not None:
                return [dict(p) for p in cached[1]]

        projects = _scan_projects()

        with _list_cache_lock:
            _list_cache = (time.monotonic(), [dict(p) for p in projects])
    return projects


def _scan_projects() -> list[dict]:
    """真正扫盘的那一层，只在缓存失效时执行。"""
    PROJECTS_DIR.mkdir(parents=True, exist_ok=True)
    projects = []
    for d in sorted(PROJECTS_DIR.iterdir(), reverse=True):
        if not d.is_dir():
            continue
        yaml_path = d / PROJECT_YAML_FILENAME
        if not yaml_path.exists():
            continue
        try:
            with open_utf(yaml_path) as fh:
                doc = yaml.safe_load(fh) or {}
        except Exception as _e:
            logger.warning("Failed to load {}: {}", yaml_path, _e)
            continue

        if ITERATIONS_DIR_NAME not in doc:
            continue

        iterations = doc.get(ITERATIONS_DIR_NAME, [])
        latest_task = ""
        project_status = doc.get("status", PROJECT_STATUS_ACTIVE)
        latest_iter_status = ""
        latest_owner = ""
        total_cost = 0.0
        if iterations:
            latest_iter = load_iteration(d.name, iterations[-1])
            if latest_iter:
                latest_task = latest_iter.get("task", "")
                latest_iter_status = latest_iter.get("status", "")
                latest_owner = latest_iter.get(PA_CURRENT_OWNER, "")
            # Aggregate cost across all iterations
            for iter_id in iterations:
                iter_doc = load_iteration(d.name, iter_id)
                if iter_doc:
                    total_cost += iter_doc.get("cost", {}).get("actual_cost_usd", 0.0)
        projects.append({
            "project_id": doc.get("project_id", d.name),
            "task": latest_task or doc.get("name", ""),
            "status": project_status,
            "latest_iter_status": latest_iter_status,
            "routed_to": "",
            PA_CURRENT_OWNER: latest_owner,
            "created_at": doc.get("created_at", ""),
            "completed_at": doc.get("archived_at"),
            "closed_at": doc.get("closed_at"),
            "participant_count": 0,
            "action_count": 0,
            "file_count": _safe_file_count(d.name),
            "is_named": True,
            "name": doc.get("name", d.name),
            "iteration_count": len(iterations),
            "cost_usd": round(total_cost, 4),
            "product_id": doc.get("product_id", ""),
        })
    return projects


def set_acceptance_criteria(project_id: str, criteria: list[str], responsible_officer: str) -> None:
    """Set or update acceptance criteria and responsible officer."""
    version, doc, key = _resolve_and_load(project_id)
    if not doc:
        return
    doc["acceptance_criteria"] = criteria
    doc["responsible_officer"] = responsible_officer
    _save_resolved(version, key, doc)


def set_project_budget(project_id: str, budget_usd: float) -> None:
    """Set estimated budget for a project."""
    version, doc, key = _resolve_and_load(project_id)
    if not doc:
        return
    cost = doc.setdefault("cost", {})
    cost["budget_estimate_usd"] = budget_usd
    _save_resolved(version, key, doc)


def record_project_cost(
    project_id: str,
    employee_id: str,
    model: str,
    input_tokens: int,
    output_tokens: int,
    cost_usd: float,
) -> None:
    """Append a cost entry to the project breakdown and update totals."""
    version, doc, key = _resolve_and_load(project_id)
    if not doc:
        return
    cost = doc.setdefault(PA_COST, {
        "budget_estimate_usd": 0.0,
        "actual_cost_usd": 0.0,
        PA_TOKEN_USAGE: {"input": 0, "output": 0, "total": 0},
        PA_BREAKDOWN: [],
    })
    cost["actual_cost_usd"] = cost.get("actual_cost_usd", 0.0) + cost_usd
    tokens = cost.setdefault(PA_TOKEN_USAGE, {"input": 0, "output": 0, "total": 0})
    tokens["input"] = tokens.get("input", 0) + input_tokens
    tokens["output"] = tokens.get("output", 0) + output_tokens
    tokens["total"] = tokens.get("total", 0) + input_tokens + output_tokens
    breakdown = cost.setdefault(PA_BREAKDOWN, [])
    breakdown.append({
        TL_FIELD_EMPLOYEE_ID: employee_id,
        "model": model,
        "input_tokens": input_tokens,
        "output_tokens": output_tokens,
        "total_tokens": input_tokens + output_tokens,
        "cost_usd": cost_usd,
    })
    _save_resolved(version, key, doc)


def get_cost_summary() -> dict:
    """Aggregate cost data across all projects."""
    total_cost = 0.0
    total_input = 0
    total_output = 0
    dept_costs: dict[str, dict] = {}  # dept -> {cost_usd, input, output}
    recent_projects = []  # [{project_id, task, cost_usd, tokens, status}]

    PROJECTS_DIR.mkdir(parents=True, exist_ok=True)
    all_dirs = sorted(PROJECTS_DIR.iterdir(), reverse=True)

    for d in all_dirs:
        if not d.is_dir():
            continue
        yaml_path = d / PROJECT_YAML_FILENAME
        if not yaml_path.exists():
            continue
        try:
            with open_utf(yaml_path) as fh:
                doc = yaml.safe_load(fh) or {}
        except Exception as _e:
            logger.warning("Failed to load {}: {}", yaml_path, _e)
            continue

        if ITERATIONS_DIR_NAME not in doc:  # pragma: no cover
            continue  # pragma: no cover

        # Aggregate cost from iterations
        for iter_id in doc.get(ITERATIONS_DIR_NAME, []):
            iter_doc = load_iteration(d.name, iter_id)
            if not iter_doc:
                continue
            cost = iter_doc.get(PA_COST, {})
            proj_cost = cost.get("actual_cost_usd", 0.0)
            tokens = cost.get(PA_TOKEN_USAGE, {})
            proj_input = tokens.get("input", 0)
            proj_output = tokens.get("output", 0)
            total_cost += proj_cost
            total_input += proj_input
            total_output += proj_output
            for entry in cost.get(PA_BREAKDOWN, []):
                eid = entry.get(TL_FIELD_EMPLOYEE_ID, "")
                from onemancompany.core.store import load_employee as _load_emp, load_ex_employees as _load_ex
                _emp_d = _load_emp(eid)
                if not _emp_d:  # pragma: no cover
                    _ex = _load_ex()  # pragma: no cover
                    _emp_d = _ex.get(eid, {})  # pragma: no cover
                dept = _emp_d.get("department", "Unknown")
                if dept not in dept_costs:
                    dept_costs[dept] = {"cost_usd": 0.0, "input": 0, "output": 0}
                dept_costs[dept]["cost_usd"] += entry.get("cost_usd", 0.0)
                dept_costs[dept]["input"] += entry.get("input_tokens", 0)
                dept_costs[dept]["output"] += entry.get("output_tokens", 0)
        if len(recent_projects) < 10:
            recent_projects.append({
                "project_id": doc.get("project_id", d.name),
                "task": doc.get("name", "")[:60],
                "cost_usd": total_cost,
                "input_tokens": total_input,
                "output_tokens": total_output,
                "total_tokens": total_input + total_output,
                "status": doc.get("status", PROJECT_STATUS_ACTIVE),
            })

    return {
        "total": {
            "cost_usd": round(total_cost, 4),
            "input_tokens": total_input,
            "output_tokens": total_output,
            "total_tokens": total_input + total_output,
        },
        "by_department": {
            dept: {
                "cost_usd": round(v["cost_usd"], 4),
                "input_tokens": v["input"],
                "output_tokens": v["output"],
                "total_tokens": v["input"] + v["output"],
            }
            for dept, v in sorted(dept_costs.items())
        },
        "recent_projects": recent_projects,
    }


