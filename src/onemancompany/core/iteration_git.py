"""Per-iteration git history — automatic commits for artifact versioning.

每个迭代目录是一个独立 git 仓库：节点产出落盘后自动 commit，
改坏了可以 ``git diff`` / ``git log`` / ``git checkout <sha> -- <file>`` 回退。
这是 OMC 从「一次性生成」走向「可增量迭代」的基础设施。

设计约束：
- 不写 C 盘：只在迭代目录（F 盘）内建 .git
- 幂等：重复调用不重复 init / 不产生空提交
- 失败静默：git 不可用时不打断员工任务，只记 warning
"""

from __future__ import annotations

import os
import subprocess
from pathlib import Path

from loguru import logger


# 内部元数据不进版本历史 —— 它们会频繁变动，提交会淹没真正的产物
IGNORE_CONTENT = """# OMC 内部元数据（非产物，不进版本历史）
nodes/
node_modules/
__pycache__/
*.jsonl
*.log
*.tmp
debug_trace.jsonl
verification.json
task_tree.yaml
iteration.yaml
.gitignore
"""


def _git(args: list[str], cwd: Path, check: bool = True) -> tuple[int, str, str]:
    """Run git with GIT_* env stripped (避免外部 worktree 环境变量干扰)。

    Windows 中文路径下 git 输出是 GBK，统一 bytes + 容错解码。
    """
    cmd = ["git", *args]
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    result = subprocess.run(cmd, cwd=cwd, capture_output=True, check=False, env=env)
    out = (result.stdout or b"").decode("utf-8", errors="replace")
    err = (result.stderr or b"").decode("utf-8", errors="replace")
    if check and result.returncode != 0:
        raise subprocess.CalledProcessError(result.returncode, cmd, out, err)
    return result.returncode, out, err


def ensure_iteration_repo(project_dir: Path) -> bool:
    """Ensure the iteration directory is a configured git repo. Idempotent."""
    if not project_dir or not project_dir.is_dir():
        return False
    try:
        if not (project_dir / ".git").is_dir():
            rc, _, _ = _git(["init", "-b", "main"], project_dir, check=False)
            if rc != 0:  # 老版本 git 不支持 -b
                rc, _, _ = _git(["init"], project_dir, check=False)
            if rc != 0:
                return False
            _git(["config", "user.email", "omc@localhost"], project_dir, check=False)
            _git(["config", "user.name", "OMC"], project_dir, check=False)

        gi = project_dir / ".gitignore"
        if not gi.exists() or "nodes/" not in gi.read_text(encoding="utf-8", errors="replace"):
            gi.write_text(IGNORE_CONTENT, encoding="utf-8")
        return True
    except Exception as exc:
        logger.warning("[iteration_git] ensure repo failed at {}: {}", project_dir, exc)
        return False


def commit_iteration(project_dir: Path, message: str) -> str | None:
    """Commit current artifacts. Returns short sha, or None if nothing changed."""
    try:
        if not ensure_iteration_repo(project_dir):
            return None
        rc, _, _ = _git(["add", "-A"], project_dir, check=False)
        if rc != 0:
            return None
        # 注意：.gitignore 自身也被忽略，所以首次 add 后 status 只反映产物
        rc, out, _ = _git(["status", "--porcelain"], project_dir, check=False)
        if rc != 0 or not out.strip():
            return None
        rc, _, err = _git(["commit", "-m", message], project_dir, check=False)
        if rc != 0:
            logger.warning("[iteration_git] commit failed at {}: {}", project_dir, err[:200])
            return None
        rc, sha, _ = _git(["rev-parse", "--short", "HEAD"], project_dir, check=False)
        return sha.strip() if rc == 0 and sha.strip() else "unknown"
    except Exception as exc:
        logger.warning("[iteration_git] commit failed at {}: {}", project_dir, exc)
        return None


def list_commits(project_dir: Path, limit: int = 20) -> list[dict]:
    """List recent commits (for UI / rollback reference)."""
    try:
        if not project_dir or not (project_dir / ".git").is_dir():
            return []
        rc, out, _ = _git(
            ["log", f"--max-count={limit}", "--pretty=format:%h|%ad|%s", "--date=short"],
            project_dir,
            check=False,
        )
        if rc != 0:
            return []
        result = []
        for line in out.splitlines():
            parts = line.split("|", 2)
            if len(parts) == 3:
                result.append({"sha": parts[0], "date": parts[1], "message": parts[2]})
        return result
    except Exception as exc:
        logger.debug("[iteration_git] list commits failed: {}", exc)
        return []


def rollback_file(project_dir: Path, file_path: str, sha: str) -> bool:
    """Restore one artifact file from a historical commit.

    Caller (API layer) is responsible for approval — this is a destructive op.
    """
    try:
        if not project_dir or not (project_dir / ".git").is_dir():
            return False
        rc, _, err = _git(
            ["checkout", sha, "--", file_path], project_dir, check=False
        )
        if rc != 0:
            logger.warning("[iteration_git] rollback failed: {}", err[:200])
            return False
        return True
    except Exception as exc:
        logger.warning("[iteration_git] rollback failed: {}", exc)
        return False


def rollback_all(project_dir: Path, sha: str) -> bool:
    """把整个迭代目录的产物恢复到某次提交。

    用于「从 checkpoint 分叉」：先回到当时的产物状态，再让新节点继续。
    受跟踪的文件被还原，之后新增的文件会被删除；``.git`` 与 ``nodes/``
    不受影响（后者不在跟踪范围内）。

    Caller (API layer) 负责审批 —— 这是破坏性操作。
    """
    try:
        if not project_dir or not (project_dir / ".git").is_dir() or not sha:
            return False
        rc, _, err = _git(["checkout", sha, "--", "."], project_dir, check=False)
        if rc != 0:
            logger.warning("[iteration_git] rollback_all checkout failed: {}", err[:200])
            return False
        # 还原后清理该提交中不存在的、已被跟踪的文件
        rc2, _, err2 = _git(["clean", "-fd", "-e", "nodes", "-e", "runtime"], project_dir, check=False)
        if rc2 != 0:
            logger.debug("[iteration_git] rollback_all clean skipped: {}", err2[:200])
        return True
    except Exception as exc:
        logger.warning("[iteration_git] rollback_all failed: {}", exc)
        return False
