"""危险指令审批：执行前向 CEO 请示，同框展示「指令内容」与「用途」。

设计要点：
  - 唯一拦截点在 core/tool_registry.py 的 execute_tool()，覆盖 LangChain 与 MCP 两条路。
  - **按「可逆性 × 影响范围」分级，而不是按工具名一刀切**。见 classify()：
      allow   只读、无副作用          → 直接执行，不打扰 CEO
      audit   工作区内写入、只读命令   → 直接执行，记一条审计日志（靠迭代 git 快照可回滚）
      confirm 项目外写入、删除、发布、
              进程/定时、权限变更     → 弹窗等 CEO 批准
  - 用 asyncio.Future 阻塞工具执行，直到 CEO 通过 API 做出批准/拒绝。
  - 用途说明优先取工具参数里的 reason/purpose/description，其次取模型调用工具前说的话。
  - 超时默认「一直等」(OMC_APPROVAL_TIMEOUT=0)，任务挂起而不是被静默拒绝；
    设成正数则可超时自动拒绝，设 OMC_DANGER_APPROVAL=0 可整体关闭。
  - 批准时可勾选「本任务内都批准」，同一任务同一工具不再重复打扰。
"""

from __future__ import annotations

import asyncio
import contextvars
import os
import re
import uuid
from datetime import datetime
from pathlib import Path

from onemancompany.core.events import CompanyEvent, EventType, event_bus
from onemancompany.core.models import EventType as ModelEventType

# 0 或负数 = 一直等待（默认）；正数 = 超时后自动拒绝
APPROVAL_TIMEOUT = float(os.getenv("OMC_APPROVAL_TIMEOUT", "0"))
_enabled_env = os.getenv("OMC_DANGER_APPROVAL", "1").strip().lower()
ENABLED = _enabled_env not in {"0", "false", "no", "off"}

# strict = 老行为（写文件也审批）；balanced = 按影响分级（默认）；off = 只拦截不可逆高危
LEVEL = (os.getenv("OMC_APPROVAL_LEVEL", "balanced") or "balanced").strip().lower()
if LEVEL not in {"strict", "balanced", "off"}:
    LEVEL = "balanced"

# ---------------------------------------------------------------------------
# 分级判据
# ---------------------------------------------------------------------------

LEVEL_ALLOW = "allow"
LEVEL_AUDIT = "audit"
LEVEL_CONFIRM = "confirm"

# 只读工具：永远不需要审批
READONLY_TOOLS = {
    "read", "ls", "glob_files", "grep_search", "read_pdf_text",
    "read_node_detail", "view_meeting_minutes", "list_colleagues",
    "list_tools", "list_assets", "list_automations", "list_background_tasks",
    "check_background_task", "list_meeting_rooms", "sprint_analytics_tool",
    "get_product_context_tool", "get_sprint_info_tool", "get_ceo_meeting_queue",
    "list_product_issues_tool", "check_blocked_issues_tool", "load_skill",
}

# 写入类工具：按「写到哪里」判级
WRITE_TOOLS = {"write", "edit", "sandbox_write_file"}
# 命令执行类工具：按「跑的是什么命令」判级
EXEC_TOOLS = {"bash", "sandbox_run_command", "sandbox_execute_code"}

# 一定要审批的工具（不可逆 / 影响公司结构 / 对外发布）
ALWAYS_CONFIRM_TOOLS = {
    "start_background_task", "stop_background_task",
    "set_cron", "stop_cron_job", "setup_webhook", "remove_webhook",
    "manage_tool_access", "update_project_team", "create_project",
    "delete_issue_tool", "delete_sprint_tool", "delete_product_tool",
    "version_management_tool", "close_sprint_tool", "resume_held_task",
}

# 名字命中即审批。用**分词边界**匹配，避免 execute_query / publish_draft /
# installed_packages 这类无关工具被误伤（旧版是裸子串匹配）。
DANGEROUS_NAME_PATTERN = re.compile(
    r"(?:^|_)(delete|remove|drop|purge|execute|install|uninstall|"
    r"publish|deploy|upload|overwrite|terminate|fire|destroy)(?:$|_)"
)

# 名字以这些后缀结尾的多半是查询类工具，即使含 execute/remove 也算只读
# （例如 execute_query / remove_whitespace / list_removed_items）
READONLY_NAME_SUFFIXES = (
    "_query", "_search", "_read", "_get", "_list", "_info", "_detail",
    "_status", "_stat", "_view", "_check", "_preview", "_dry_run",
)

# 构建 / 测试命令：会跑代码但不会破坏数据（有 git 快照兜底），免审批只记账
BUILD_TEST_PATTERN = re.compile(
    r"^\s*(?:"
    r"python[0-9.]*\s+-m\s+(?:pytest|unittest|ruff|mypy|compileall)|"
    r"pytest(?:\s|$)|uv\s+run\s+(?:pytest|ruff|mypy)|"
    r"npm\s+(?:run\s+)?(?:test|build|lint|check|typecheck)(?:\s|$)|"
    r"pnpm\s+(?:test|build|lint)|yarn\s+(?:test|build|lint)|"
    r"npx\s+(?:tsc|eslint|vitest|jest)|tsc(?:\s|$)|"
    r"cargo\s+(?:test|build|check|clippy)|go\s+(?:test|build|vet)(?:\s|$)|"
    r"make\s+(?:test|check|build)(?:\s|$)|dotnet\s+(?:build|test)|"
    r"mvn\s+(?:test|package)|gradle\s+(?:test|build)"
    r")"
)

# bash 只读白名单：首词命中即可（不含写盘 / 改系统 / 外发）
READONLY_CMD_HEADS = {
    "ls", "dir", "cat", "head", "tail", "grep", "rg", "find", "wc", "pwd",
    "echo", "which", "where", "type", "stat", "du", "df", "tree", "file",
    "sort", "uniq", "cut", "tr", "diff", "comm", "basename", "dirname",
    "realpath", "md5sum", "sha256sum", "git", "python", "python3", "node",
    "npm", "pip", "pytest", "uv", "conda", "java", "javac", "tsc", "make",
    "cargo", "go", "dotnet", "mvn", "gradle",
}
# git/npm/pip 这类多子命令工具：只有这些子命令算只读
READONLY_SUBCOMMANDS = {
    "git": {
        "status", "diff", "log", "show", "rev-parse",
        "describe", "blame", "ls-files", "shortlog", "grep",
    },
    "npm": {"ls", "list", "view", "outdated", "config", "prefix", "root"},
    "pip": {"list", "show", "freeze", "--version", "-V"},
    "conda": {"list", "info", "--version", "-V"},
    "python": {"--version", "-V"},
    "python3": {"--version", "-V"},
    "node": {"--version", "-v"},
    "uv": {"--version", "pip"},
    "pytest": None,  # None = 无子命令限制，但会在下面被「副作用关键词」兜住
    "go": {"version", "env", "list", "vet"},
    "cargo": {"--version", "tree", "metadata"},
    "java": {"-version", "--version"},
    "javac": {"-version", "--version"},
    "tsc": {"--version", "-v", "--noEmit"},
    "make": {"-n", "--dry-run"},
    "dotnet": {"--info", "--version"},
    "mvn": {"--version", "-v"},
    "gradle": {"--version"},
}
# 命令里出现这些片段就不算只读（写盘 / 删除 / 外发 / 提权 / 改系统）
CMD_RISK_PATTERN = re.compile(
    r"(?:^|[^>])>{1,2}\s*\S|"                                  # 重定向写文件
    r"`|\$\(|"                                                  # 命令替换
    r"\brm\b|\bdel\b|\brmdir\b|\bmv\b|\bcp\b|\btee\b|\bxargs\b|\bchmod\b|\bchown\b|"
    r"\bmkfs\b|\bdd\b|\bformat\b|\bshutdown\b|\breboot\b|\btaskkill\b|\bkill\b|"
    r"\breg\b|\bsc\s+delete\b|\bnet\s+stop\b|\bsystemctl\b|\brmdir\b|"
    r"\bsudo\b|\brunas\b|\bcurl\b|\bwget\b|\bssh\b|\bscp\b|\bnc\b|"
    r"\bpip\s+(?:install|uninstall)\b|\bnpm\s+(?:i|install|uninstall|-g)\b|"
    r"\bconda\s+(?:install|remove|update)\b|\bapt\b|\byum\b|\bchoco\b|\bwinget\b|"
    r"-delete\b|-exec\b|--force\b|--hard\b|--output\b|Remove-Item|Invoke-|Set-Item",
    re.IGNORECASE,
)


def _first_words(cmd: str) -> list[list[str]]:
    """按管道 / 分隔符切段，返回每段的词列表（用于逐段判断只读）。"""
    parts = re.split(r"\|\||&&|;|\|", cmd or "")
    return [p.strip().split() for p in parts if p.strip()]


def is_readonly_command(cmd: str) -> bool:
    """判断一条 shell 命令是否「纯粹读取」，用于 bash 免审批。"""
    text = (cmd or "").strip()
    if not text:
        return True
    if CMD_RISK_PATTERN.search(text):
        return False
    segments = _first_words(text)
    if not segments:
        return False
    for words in segments:
        head = os.path.basename(words[0]).lower()
        # 去掉 .exe
        head = head[:-4] if head.endswith(".exe") else head
        if head not in READONLY_CMD_HEADS:
            return False
        allowed_subs = READONLY_SUBCOMMANDS.get(head, "__missing__")
        if allowed_subs == "__missing__":
            continue
        if allowed_subs is None:
            continue
        if len(words) < 2:
            return False
        sub = words[1].lower()
        # 支持 `python -V` 这种
        if sub.startswith("-") and not any(sub.startswith(a) for a in allowed_subs if a.startswith("-")):
            return False
        if not sub.startswith("-") and sub not in allowed_subs:
            return False
    return True


def _project_dir(employee_id: str = "") -> str:
    """当前任务所属项目工作区（拿不到就返回空串）。

    先按 employee_id 精确取正在执行的 entry，再退回按 node_id 找 —— 多员工并发时
    仅靠 node_id 可能匹配到别人的任务，导致判错「项目内 / 项目外」。
    """
    try:
        from onemancompany.core.vessel import _current_task_id, _current_vessel

        vessel = _current_vessel.get(None)
        if not vessel:
            return ""
        entries = getattr(getattr(vessel, "manager", None), "_current_entries", None) or {}
        entry = entries.get(employee_id) if employee_id else None
        if entry is None:
            node_id = _current_task_id.get("") or ""
            for e in entries.values():
                if not node_id or e.node_id == node_id:
                    entry = e
                    break
        if entry is None:
            return ""
        from onemancompany.core.task_tree import get_tree

        tree = get_tree(entry.tree_path)
        node = tree.get_node(entry.node_id) if tree else None
        pdir = (getattr(node, "project_dir", "") or "") if node else ""
        if pdir:
            return pdir
        from pathlib import Path

        return str(Path(entry.tree_path).parent)
    except Exception:
        return ""


def _inside_project(target: str, employee_id: str = "") -> bool:
    """目标路径是否落在当前项目工作区内（相对路径按项目目录解析）。"""
    from pathlib import Path

    if not target:
        return False
    proj = _project_dir(employee_id)
    if not proj:
        return False
    try:
        root = Path(proj).resolve()
        p = Path(target)
        if not p.is_absolute():
            p = root / target
        p.resolve().relative_to(root)
        return True
    except Exception:
        return False


def _write_target(args: dict) -> str:
    return str(
        args.get("file_path") or args.get("path") or args.get("file")
        or args.get("filename") or ""
    )


def classify(tool_name: str, args: dict, employee_id: str = "") -> tuple[str, str]:
    """给一次工具调用定级。返回 (level, 一句话理由)。"""
    name = (tool_name or "").lower()
    if not name:
        return LEVEL_ALLOW, ""

    # 1) 只读工具
    if name in READONLY_TOOLS:
        return LEVEL_ALLOW, "只读操作"
    # 查询/预览类（execute_query、list_removed_items…）即使含敏感词也只读
    if name.endswith(READONLY_NAME_SUFFIXES) and name not in ALWAYS_CONFIRM_TOOLS:
        return LEVEL_ALLOW, "查询类操作"

    if LEVEL == "strict":
        # 老行为：写文件也审批，但仍修掉子串误伤
        if name in ALWAYS_CONFIRM_TOOLS or name in WRITE_TOOLS or name in EXEC_TOOLS:
            return LEVEL_CONFIRM, "写文件 / 执行命令需要确认"
        if DANGEROUS_NAME_PATTERN.search(name):
            return LEVEL_CONFIRM, "工具名含破坏性动作"
        return LEVEL_ALLOW, ""

    # 2) 明确需要审批的（不可逆 / 结构变更 / 对外发布）
    if name in ALWAYS_CONFIRM_TOOLS:
        return LEVEL_CONFIRM, "会改变公司结构、进程或定时任务"
    if DANGEROUS_NAME_PATTERN.search(name):
        return LEVEL_CONFIRM, "工具名含删除 / 发布 / 安装等不可逆动作"

    # 3) 写文件：用与 write() 完全相同的解析器算出真实落点，再按落点判级。
    #    这样「审批放行的位置」与「工具实际写入的位置」永远不会错位。
    if name in WRITE_TOOLS:
        target = _write_target(args)
        if not target:
            return LEVEL_CONFIRM, "无法确定写入位置"
        try:
            from onemancompany.agents.common_tools import (
                _is_allowed_path,
                _resolve_writable_path,
            )
            from onemancompany.core.config import DATA_ROOT

            resolved = _resolve_writable_path(str(target), employee_id)
            if resolved is None or not _is_allowed_path(resolved):
                # 围栏本身就会拒掉，没必要为一次注定失败的写去打扰 CEO
                return LEVEL_ALLOW, "路径不在可写围栏内，会被写入工具直接拒绝"
            rp = Path(resolved).resolve()

            proj = _project_dir(employee_id)
            if proj:
                try:
                    rp.relative_to(Path(proj).resolve())
                    return LEVEL_AUDIT, "写入当前项目工作区"
                except ValueError:
                    pass
            try:
                rp.relative_to(Path(DATA_ROOT).resolve())
                return LEVEL_AUDIT, "写入公司数据目录 / 员工工作区"
            except ValueError:
                pass
            if LEVEL == "off":
                return LEVEL_AUDIT, "宽松档：写入源码目录仅记账"
            return LEVEL_CONFIRM, "修改一人公司自身源码"
        except Exception:
            if LEVEL == "off":
                return LEVEL_AUDIT, "宽松档：无法确认落点，仅记账"
            if _inside_project(target, employee_id):
                return LEVEL_AUDIT, "写入当前项目工作区"
            return LEVEL_CONFIRM, "无法确认写入位置，按项目外处理"

    # 4) 执行命令：只读命令放行，其余要批
    if name in EXEC_TOOLS:
        cmd = str(args.get("command") or args.get("code") or "")
        if name == "sandbox_execute_code":
            return LEVEL_CONFIRM, "执行代码片段"
        if is_readonly_command(cmd):
            return LEVEL_AUDIT, "只读命令"
        if BUILD_TEST_PATTERN.match(cmd or "") and not CMD_RISK_PATTERN.search(cmd or ""):
            return LEVEL_AUDIT, "构建 / 测试命令"
        if LEVEL == "off" and not CMD_RISK_PATTERN.search(cmd or ""):
            return LEVEL_AUDIT, "宽松档：未命中高危片段的命令"
        return LEVEL_CONFIRM, "执行系统命令"

    # 5) 其余（业务类工具）默认放行
    return LEVEL_ALLOW, ""


def is_dangerous(tool_name: str, args: dict | None = None, employee_id: str = "") -> bool:
    """兼容旧调用：是否必须审批。"""
    return classify(tool_name, args or {}, employee_id)[0] == LEVEL_CONFIRM


# ---------------------------------------------------------------------------
# 用途说明
# ---------------------------------------------------------------------------

_pending: dict[str, asyncio.Future] = {}
_pending_info: dict[str, dict] = {}
_intent_var: contextvars.ContextVar[str] = contextvars.ContextVar("tool_intent", default="")
_intent_by_employee: dict[str, str] = {}
# (employee_id, tool_name) -> 授权生效的任务/节点 id
_grants: dict[tuple[str, str], str] = {}
# (employee_id, tool_name) -> 最近一次批准时的任务 id（用于「本任务内都批准」）
_audit_log: list[dict] = []


def set_tool_intent(text: str, employee_id: str = "") -> None:
    """记录模型在调用工具前说的话，作为「用途」的兜底来源。"""
    if not text:
        return
    snippet = text.strip()[:1200]
    _intent_var.set(snippet)
    if employee_id:
        _intent_by_employee[employee_id] = snippet


def get_tool_intent(employee_id: str = "") -> str:
    value = _intent_var.get("")
    if value:
        return value
    return _intent_by_employee.get(employee_id, "")


def _auto_purpose(tool_name: str, args: dict) -> str:
    """在工具没有用途字段时，生成一句可读的中文说明。"""
    path = (
        args.get("file_path") or args.get("path") or args.get("file")
        or args.get("filename") or ""
    )
    command = args.get("command") or args.get("code") or args.get("script") or ""
    target = args.get("target") or args.get("url") or args.get("name") or ""
    detail = path or target or (str(command)[:120] if command else "")
    suffix = f"：{detail}" if detail else ""

    if tool_name in {"write", "edit", "sandbox_write_file"}:
        action = "写入文件" if tool_name != "edit" else "修改文件"
    elif tool_name in {"bash", "sandbox_run_command"}:
        action = "执行系统命令"
    elif tool_name in {"sandbox_execute_code"}:
        action = "执行代码"
    elif tool_name.startswith("delete") or tool_name.startswith("remove"):
        action = "删除内容"
    elif "cron" in tool_name or "webhook" in tool_name:
        action = "修改自动化任务"
    elif tool_name.startswith("stop") or "terminate" in tool_name:
        action = "终止进程或任务"
    else:
        action = "执行变更操作"
    return f"员工请求{action}{suffix}。请在批准后继续。"


def build_purpose(tool_name: str, args: dict, employee_id: str = "") -> tuple[str, str]:
    """返回 (用途说明, 来源)。"""
    for key in ("reason", "purpose", "why", "description"):
        val = args.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip(), f"工具参数 {key}"
    intent = get_tool_intent(employee_id)
    if intent.strip():
        # 一次说明只对应一次工具调用，取完即清，避免后续工具复用过期用途
        _intent_var.set("")
        if employee_id:
            _intent_by_employee.pop(employee_id, None)
        return intent.strip(), "模型调用前的说明"
    return _auto_purpose(tool_name, args), "根据指令自动生成"


def _command_preview(tool_name: str, args: dict) -> str:
    """把工具调用整理成人类可读的「指令内容」。"""
    lines = [f"工具：{tool_name}"]
    for key, value in args.items():
        if key in {"employee_id", "reason", "purpose", "why"}:
            continue
        text = str(value)
        if len(text) > 600:
            text = text[:600] + f"…（共 {len(str(value))} 字）"
        lines.append(f"  {key}: {text}")
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# 执行拦截
# ---------------------------------------------------------------------------

def _grant_key(employee_id: str, tool_name: str) -> tuple[str, str]:
    return (employee_id or "", (tool_name or "").lower())


def add_audit(employee_id: str, tool_name: str, args: dict, reason: str) -> None:
    """记录一条「已自动放行」的变更操作，供事后追溯。"""
    entry = {
        "employee_id": employee_id,
        "tool_name": tool_name,
        "target": _write_target(args) or str(args.get("command") or "")[:200],
        "reason": reason,
        "at": datetime.now().isoformat(timespec="seconds"),
    }
    _audit_log.append(entry)
    del _audit_log[:-500]
    try:
        from onemancompany.core.logging import logger  # type: ignore

        logger.info("[审批/记账] {} {} → {}", employee_id or "-", tool_name, entry["target"])
    except Exception:
        pass


def recent_audit(limit: int = 50) -> list[dict]:
    return _audit_log[-limit:]


async def request_approval(
    employee_id: str, tool_name: str, args: dict
) -> tuple[bool, str]:
    """工具执行前的拦截点。返回 (是否放行, 说明)。"""
    if not ENABLED:
        return True, ""

    level, reason = classify(tool_name, args, employee_id)
    if level == LEVEL_ALLOW:
        return True, ""
    if level == LEVEL_AUDIT:
        add_audit(employee_id, tool_name, args, reason)
        return True, ""

    from onemancompany.core.vessel import _current_task_id

    node_id = _current_task_id.get("") or ""
    if node_id and _grants.get(_grant_key(employee_id, tool_name)) == node_id:
        return True, ""

    request_id = uuid.uuid4().hex[:12]
    purpose, source = build_purpose(tool_name, args, employee_id)
    instruction = _command_preview(tool_name, args)
    loop = asyncio.get_running_loop()
    future: asyncio.Future = loop.create_future()
    _pending[request_id] = future

    payload = {
        "request_id": request_id,
        "employee_id": employee_id,
        "tool_name": tool_name,
        "instruction": instruction,
        "purpose": purpose,
        "purpose_source": source,
        "reason": reason,
        "level": level,
        "node_id": node_id,
        "project_id": node_id,
        "created_at": datetime.now().isoformat(),
        "timeout": int(APPROVAL_TIMEOUT) if APPROVAL_TIMEOUT > 0 else 0,
    }
    _pending_info[request_id] = payload

    try:
        await event_bus.publish(
            CompanyEvent(
                type=ModelEventType.APPROVAL_REQUEST,
                payload=payload,
                agent=employee_id or "SYSTEM",
            )
        )
        try:
            if APPROVAL_TIMEOUT > 0:
                approved, note = await asyncio.wait_for(future, timeout=APPROVAL_TIMEOUT)
            else:
                approved, note = await future
        except asyncio.TimeoutError:
            return False, f"等待 CEO 批准超时（{int(APPROVAL_TIMEOUT)} 秒），已自动取消"
        if approved:
            return True, f"CEO 已批准{('：' + note) if note else ''}"
        return False, f"CEO 已拒绝{('：' + note) if note else ''}"
    finally:
        _pending.pop(request_id, None)
        _pending_info.pop(request_id, None)


def list_pending() -> list[dict]:
    """列出仍在等待 CEO 决策的请求，供页面刷新后恢复弹窗。"""
    result = []
    for rid, info in list(_pending_info.items()):
        if rid not in _pending or _pending[rid].done():
            continue
        result.append({**info, "request_id": rid})
    return result


def decide_approval(
    request_id: str,
    approved: bool,
    note: str = "",
    remember: bool = False,
) -> bool:
    """CEO 决策回传。返回是否找到待审批请求。

    remember=True 表示「本任务内该工具都放行」，同任务后续同类调用不再打扰。
    """
    future = _pending.get(request_id)
    if future is None or future.done():
        return False
    if approved and remember:
        info = _pending_info.get(request_id) or {}
        node_id = info.get("node_id") or ""
        if node_id:
            _grants[_grant_key(info.get("employee_id", ""), info.get("tool_name", ""))] = node_id
    future.set_result((bool(approved), (note or "").strip()))
    return True


def pending_count() -> int:
    return len(_pending)


def describe_levels() -> dict:
    """给前端/调试用：当前档位与各工具的定级。"""
    return {
        "level": LEVEL,
        "enabled": ENABLED,
        "timeout": int(APPROVAL_TIMEOUT) if APPROVAL_TIMEOUT > 0 else 0,
        "readonly_tools": sorted(READONLY_TOOLS),
        "write_tools": sorted(WRITE_TOOLS),
        "exec_tools": sorted(EXEC_TOOLS),
        "always_confirm": sorted(ALWAYS_CONFIRM_TOOLS),
        "grants": [{"employee_id": k[0], "tool_name": k[1]} for k in list(_grants)],
    }
