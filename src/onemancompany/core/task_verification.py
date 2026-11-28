"""Task verification — runtime evidence collection for task completion.

Scans execution logs to build verification evidence:
- Which tools were called and their results
- Unresolved errors (tool failures not followed by a success)
- Files created/modified during execution

This evidence is attached to the task node and injected into reviewer prompts,
so reviewers have concrete data instead of relying on the employee's claims.
"""
from __future__ import annotations

import ast
import json
from dataclasses import dataclass, field
from pathlib import Path

from loguru import logger

from onemancompany.core.config import ENCODING_UTF8


@dataclass
class VerificationEvidence:
    """Evidence collected from a task's execution log."""
    tools_called: list[str] = field(default_factory=list)
    tools_succeeded: list[str] = field(default_factory=list)
    tools_failed: list[dict] = field(default_factory=list)  # [{"tool": name, "error": msg}]
    unresolved_errors: list[dict] = field(default_factory=list)  # failures not followed by success
    files_written: list[str] = field(default_factory=list)
    commands_run: list[dict] = field(default_factory=list)  # [{"cmd": str, "exit_code": int}]

    @property
    def has_unresolved_errors(self) -> bool:
        return len(self.unresolved_errors) > 0

    @property
    def summary(self) -> str:
        """One-line summary for quick display."""
        parts = []
        if self.tools_called:
            parts.append(f"{len(self.tools_called)} tool calls")
        if self.tools_succeeded:
            parts.append(f"{len(self.tools_succeeded)} succeeded")
        if self.unresolved_errors:
            parts.append(f"⚠ {len(self.unresolved_errors)} unresolved error(s)")
        if self.files_written:
            parts.append(f"{len(self.files_written)} file(s) written")
        return ", ".join(parts) if parts else "no tool activity"

    def to_dict(self) -> dict:
        return {
            "tools_called": self.tools_called,
            "tools_succeeded": self.tools_succeeded,
            "tools_failed": self.tools_failed,
            "unresolved_errors": self.unresolved_errors,
            "files_written": self.files_written,
            "commands_run": self.commands_run,
        }

    def to_review_block(self) -> str:
        """Format as a text block for injection into reviewer prompts."""
        # [中文] 这个块会进入评审 prompt，评审 Agent 会据此写中文的验收备注。
        lines = ["[验证证据]"]

        if not self.tools_called and not self.files_written:
            lines.append("  执行过程中没有调用任何工具，工作区也没有新产物。")
            return "\n".join(lines)

        if self.tools_called:
            lines.append(f"  调用过的工具：{', '.join(self.tools_called)}")

        if self.files_written:
            for f in self.files_written[:5]:
                lines.append(f"  ✓ 已写入文件：{f}")
            if len(self.files_written) > 5:
                lines.append(f"  ... 另有 {len(self.files_written) - 5} 个")

        if self.commands_run:
            for cmd in self.commands_run[:3]:
                icon = "✓" if cmd.get("exit_code", -1) == 0 else "✗"
                lines.append(f"  {icon} 命令：{cmd.get('cmd', '?')[:80]}（退出码 {cmd.get('exit_code', '?')}）")

        if self.unresolved_errors:
            lines.append("  ⚠ 未解决的错误：")
            for err in self.unresolved_errors:
                lines.append(f"    - {err.get('tool', '?')}: {err.get('error', '?')[:100]}")

        lines.append("[/验证证据]")
        return "\n".join(lines)


def collect_evidence(project_dir: str, node_id: str) -> VerificationEvidence:
    """Scan a node's execution log and build verification evidence.

    Parses the JSONL execution log to extract:
    - tool_call entries → tools_called
    - tool_result entries → success/failure tracking
    - write tool calls → files_written
    - bash tool calls → commands_run with exit codes

    [PATCH] 若日志里没有 tool_call（standalone 员工的特征，见下方说明），
    则退化为"按工作区产物回填 files_written"，避免评审拿到空证据。
    """
    evidence = VerificationEvidence()
    log_path = Path(project_dir) / "nodes" / node_id / "execution.log"

    # Track tool errors: tool_name → error_msg (cleared on success)
    error_tracker: dict[str, str] = {}

    if log_path.exists():
        try:
            for line in log_path.read_text(encoding=ENCODING_UTF8).splitlines():
                try:
                    entry = json.loads(line)
                except json.JSONDecodeError:
                    logger.debug("[verification] Skipping malformed JSONL line in {}", log_path)
                    continue

                log_type = entry.get("type", "")
                content = entry.get("content", "")

                if log_type == "tool_call":
                    _parse_tool_call(content, evidence)
                elif log_type == "tool_result":
                    _parse_tool_result(content, evidence, error_tracker)
        except Exception as e:
            logger.debug("[verification] Failed to parse execution log {}: {}", log_path, e)

    # Remaining errors in tracker are unresolved
    for tool_name, error_msg in error_tracker.items():
        evidence.unresolved_errors.append({"tool": tool_name, "error": error_msg})

    # [PATCH] 兜底：standalone 员工（talent 自带 run.py 子进程）的整段执行
    # 只会往 execution.log 写一条 result，工具调用完全不以 tool_call 形式落盘
    # （run.py 用 create_react_agent 跑完直接 print，没有任何 callback）。
    # 结果就是 collect_evidence() 永远返回空，verification.json 不生成，
    # 评审 prompt 里完全没有证据 —— 明明写出了成品，评审却只能凭结果文本猜。
    #
    # 这里按"工作区里在本次执行期间新增/修改的文件"回填 files_written，
    # 让评审至少能看到「到底产出了哪些文件、多大、什么时候写的」。
    if not evidence.files_written:
        evidence.files_written = _scan_workspace_outputs(project_dir, node_id)

    return evidence


# 扫描工作区产物时要跳过的元数据文件/目录（不是交付物）
_META_FILES = frozenset({
    "debug_trace.jsonl", "task_tree.yaml", "project.yaml",
    "execution.log", "verification.json", "progress.log",
    "task_history.json", "task_index.yaml",
})
_META_DIRS = frozenset({"nodes", ".git", "__pycache__", "workspace"})


def _scan_workspace_outputs(project_dir: str, node_id: str) -> list[str]:
    """Return files under the project workspace that look like deliverables.

    [PATCH] 以该节点 execution.log 的时间跨度作为"执行窗口"，只把窗口内
    新增/修改的文件算作本次产出，避免把上一轮 iteration 的老文件也归给本节点。
    时间窗口拿不到时退回"全部非元数据文件"。
    """
    base = Path(project_dir)
    if not base.is_dir():
        return []

    start_ts, end_ts = _execution_window(base, node_id)

    out: list[str] = []
    try:
        for p in base.rglob("*"):
            if not p.is_file():
                continue
            if p.name in _META_FILES:
                continue
            try:
                rel_parts = p.relative_to(base).parts[:-1]
            except ValueError:
                continue
            if any(part in _META_DIRS for part in rel_parts):
                continue
            try:
                mtime = p.stat().st_mtime
            except OSError:
                continue
            # 2s 容差：日志写入与文件落盘之间可能有毫秒级抖动
            if start_ts and mtime < start_ts - 2:
                continue
            if end_ts and mtime > end_ts + 2:
                continue
            # 存相对路径（相对项目工作区根），评审 prompt 里更好读
            try:
                out.append(str(p.relative_to(base)).replace("\\", "/"))
            except ValueError:
                out.append(str(p))
    except Exception as e:
        logger.debug("[verification] Failed to scan workspace {}: {}", base, e)

    return sorted(out)


def _execution_window(base: Path, node_id: str) -> tuple[float, float]:
    """Read the node's execution.log to get its (start, end) wall-clock window.

    上界取值的优先级（越靠前越精确）：
      1) 本节点日志里的显式 ``end`` 记录 —— 正常收尾的节点都有；
      2) **同 iteration 内下一个节点的 start** —— 被 kill / 未收尾时，
         用"下一个任务的启动时刻"当上界，窗口依然精确；
      3) 都不存在 → 0.0（不限上界）。

    [为什么不能用"本节点最后一条日志的 ts"当上界]
    standalone 员工（run.py 子进程）整段执行只写 start → start 两行，
    之后静默到结束。最后一条 ts 就停在"刚启动"，窗口不足 1 秒，
    真正落盘的产物全被过滤掉，等于又退回"证据为空"的老问题。

    [为什么必须有上界]
    没有上界时，先启动的上游节点（EA / 评审）会把下游执行节点产出的文件
    也算成自己的战果 —— 实测 EA 节点和评审节点都报告"已写入 index.html"，
    与事实不符，会误导评审。用「下一个节点的 start」切分最贴合串行派发模型。
    """
    from datetime import datetime as _dt

    def _read_log(path: Path) -> tuple[str, str]:
        """Return (first_ts, explicit_end_ts) of one execution.log."""
        first = end_ts = ""
        try:
            for line in path.read_text(encoding=ENCODING_UTF8, errors="replace").splitlines():
                try:
                    entry = json.loads(line)
                except json.JSONDecodeError:
                    continue
                ts = entry.get("ts", "")
                if not ts:
                    continue
                if not first:
                    first = ts
                if entry.get("type") in ("end", "task_end", "finished"):
                    end_ts = ts
        except OSError:
            pass
        return first, end_ts

    log_path = base / "nodes" / node_id / "execution.log"
    if not log_path.exists():
        return 0.0, 0.0

    try:
        first, end_ts = _read_log(log_path)
        start = _dt.fromisoformat(first).timestamp() if first else 0.0
        if end_ts:
            return start, _dt.fromisoformat(end_ts).timestamp()

        # 无显式 end → 找同一 iteration 里"下一个"节点的启动时刻
        next_start = 0.0
        nodes_dir = base / "nodes"
        if nodes_dir.is_dir() and start:
            for sub in nodes_dir.iterdir():
                if not sub.is_dir() or sub.name == node_id:
                    continue
                other_log = sub / "execution.log"
                if not other_log.exists():
                    continue
                other_first, _ = _read_log(other_log)
                if not other_first:
                    continue
                try:
                    other_ts = _dt.fromisoformat(other_first).timestamp()
                except ValueError:
                    continue
                if other_ts > start and (next_start == 0.0 or other_ts < next_start):
                    next_start = other_ts
        return start, next_start
    except Exception:
        return 0.0, 0.0


def _parse_tool_call(content: str, evidence: VerificationEvidence) -> None:
    """Parse a tool_call log entry."""
    # Format: "tool_name({args})" or "tool_name → ..."
    if not content:
        return

    # Extract tool name from "tool_name({...})" format
    paren_idx = content.find("(")
    if paren_idx > 0:
        tool_name = content[:paren_idx].strip()
        evidence.tools_called.append(tool_name)

        # Extract args for specific tools
        args_str = content[paren_idx + 1:].rstrip(")")
        args = {}
        if args_str.startswith("{"):
            try:
                args = json.loads(args_str)
            except json.JSONDecodeError:
                try:
                    args = ast.literal_eval(args_str)
                except (ValueError, SyntaxError):
                    args = {}

        if tool_name == "write" and args.get("file_path"):
            evidence.files_written.append(args["file_path"])
        elif tool_name == "bash" and args.get("command"):
            evidence.commands_run.append({"cmd": args["command"], "exit_code": None})


def _parse_tool_result(content: str, evidence: VerificationEvidence, error_tracker: dict) -> None:
    """Parse a tool_result log entry and track errors."""
    if not content:
        return

    # Format: "tool_name → content='...'" or "tool_name → {'status': 'error', ...}"
    arrow_idx = content.find(" → ")
    if arrow_idx < 0:
        return

    tool_name = content[:arrow_idx].strip()

    result_str = content[arrow_idx + 3:]

    # Check for error indicators
    is_error = False
    error_msg = ""

    if '"status": "error"' in result_str or "'status': 'error'" in result_str:
        is_error = True
        # Extract error message
        for pattern in ['"message": "', "'message': '"]:
            idx = result_str.find(pattern)
            if idx >= 0:
                start = idx + len(pattern)
                end = result_str.find('"', start)
                if end < 0:
                    end = result_str.find("'", start)
                error_msg = result_str[start:end] if end > start else result_str[start:start + 100]
                break

    # bash: check exit code
    if tool_name == "bash":
        if '"returncode": 0' in result_str or "'returncode': 0" in result_str:
            is_error = False
            # Update last bash command with exit code
            for cmd in reversed(evidence.commands_run):
                if cmd.get("exit_code") is None:
                    cmd["exit_code"] = 0
                    break
        else:
            # Non-zero exit code
            for code_pattern in ['"returncode": ', "'returncode': "]:
                idx = result_str.find(code_pattern)
                if idx >= 0:
                    code_str = result_str[idx + len(code_pattern):idx + len(code_pattern) + 5]
                    try:
                        exit_code = int(code_str.split(",")[0].split("}")[0])
                        for cmd in reversed(evidence.commands_run):
                            if cmd.get("exit_code") is None:
                                cmd["exit_code"] = exit_code
                                break
                        if exit_code != 0:
                            is_error = True
                            error_msg = f"exit code {exit_code}"
                    except ValueError:
                        logger.debug("[verification] Non-numeric returncode in bash result")

    if is_error:
        evidence.tools_failed.append({"tool": tool_name, "error": error_msg})
        error_tracker[tool_name] = error_msg
    else:
        evidence.tools_succeeded.append(tool_name)
        # Clear error for this tool — it succeeded after a previous failure
        error_tracker.pop(tool_name, None)
