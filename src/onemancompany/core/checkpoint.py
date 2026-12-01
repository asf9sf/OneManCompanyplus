"""Runtime event stream + checkpoints — 让"过程"可回放、可分叉。

设计目标
--------
1. **统一事件流**：模型看到的一切（提示词、输出、工具调用、工具结果）落进
   一份 append-only 的 ``runtime/events.jsonl``，字段结构化，带哈希链。
   这与 ``nodes/{id}/execution.log`` 互补：那边是给人和 trace 视图看的字符串，
   这边是给程序重放/分析用的结构化真值。

2. **Checkpoint**：每个工具结果之后落一个恢复点，记录产物 git sha 与已完成的
   动作序列。失败或跑偏时不必整轮重跑。

3. **分叉**：``build_resume_brief()`` 产出"从某一步重跑"所需的上下文摘要，
   由 API 层据此新建分支节点并注入纠正意见。

设计约束
--------
- **绝不打断主流程**：所有写入包在 try/except 里，失败只记 warning。
- **单写者**：服务是单进程，进程内用 ``threading.Lock`` 串行化。
- **不写 C 盘**：只落在项目（迭代）目录下的 ``runtime/``。
- **载荷截断**：单条字符串字段超过 ``MAX_PAYLOAD_CHARS`` 时截断并标注原长，
  完整内容仍可在 ``execution.log`` 里查到。
"""

from __future__ import annotations

import ast
import hashlib
import json
import threading
import time
from dataclasses import asdict, dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any, Iterable

from loguru import logger

from onemancompany.core.config import ENCODING_UTF8

# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------
RUNTIME_DIR_NAME = "runtime"
EVENTS_FILENAME = "events.jsonl"
CHECKPOINTS_DIR_NAME = "checkpoints"

GENESIS_HASH = "0" * 64
MAX_PAYLOAD_CHARS = 8000
MAX_SEQ_SCAN_BYTES = 64 * 1024

# 这些类型的事件之后落一个恢复点
CHECKPOINT_TRIGGER_TYPES = frozenset({"tool_result", "result", "error"})

# 写文件类工具名片段 —— 命中则在 checkpoint 时尝试提交产物快照
_ARTIFACT_TOOL_HINTS = ("write", "edit", "patch", "create", "append", "apply")

_LOCK = threading.RLock()
_SEQ_CACHE: dict[str, int] = {}
_HASH_CACHE: dict[str, str] = {}


# ---------------------------------------------------------------------------
# 数据结构
# ---------------------------------------------------------------------------
@dataclass
class Event:
    """一条不可变事件。``hash`` 由 ``prev_hash`` + 正文派生，形成哈希链。"""

    seq: int
    ts: str
    type: str
    node_id: str = ""
    employee_id: str = ""
    payload: dict = field(default_factory=dict)
    prev_hash: str = GENESIS_HASH
    hash: str = ""

    def to_dict(self) -> dict:
        return asdict(self)


# ---------------------------------------------------------------------------
# 路径
# ---------------------------------------------------------------------------
def runtime_dir(project_dir: str | Path) -> Path:
    return Path(project_dir) / RUNTIME_DIR_NAME


def events_path(project_dir: str | Path) -> Path:
    return runtime_dir(project_dir) / EVENTS_FILENAME


def checkpoints_dir(project_dir: str | Path) -> Path:
    return runtime_dir(project_dir) / CHECKPOINTS_DIR_NAME


# ---------------------------------------------------------------------------
# 内部工具
# ---------------------------------------------------------------------------
def _truncate_value(value: Any) -> tuple[Any, bool]:
    """递归截断超长字符串，返回 (新值, 是否有截断)。"""
    if isinstance(value, str):
        if len(value) <= MAX_PAYLOAD_CHARS:
            return value, False
        return value[:MAX_PAYLOAD_CHARS], True
    if isinstance(value, dict):
        out: dict = {}
        flag = False
        for key, val in value.items():
            new_val, was = _truncate_value(val)
            out[key] = new_val
            flag = flag or was
        return out, flag
    if isinstance(value, list):
        head = value[:50]
        flag = len(value) > 50
        out_list: list = []
        for item in head:
            new_item, was = _truncate_value(item)
            out_list.append(new_item)
            flag = flag or was
        if len(value) > 50:
            out_list.append({"__truncated_items__": len(value) - 50})
        return out_list, flag
    return value, False


def _normalize_payload(event_type: str, content: Any) -> dict:
    """把 _log_node 传来的 str / dict 统一成结构化 payload。

    tool_call 与 tool_result 的原始 dict 已含 tool_name / tool_args /
    tool_result，这里原样保留 —— 这正是旧链路在落盘时丢掉的部分。
    """
    if isinstance(content, dict):
        payload = {k: v for k, v in content.items()}
    elif isinstance(content, str):
        payload = {"content": content}
    else:
        payload = {"content": "" if content is None else str(content)}

    truncated: list[str] = []
    for key, value in list(payload.items()):
        new_value, was_truncated = _truncate_value(value)
        payload[key] = new_value
        if was_truncated:
            truncated.append(key)
    if truncated:
        payload["__truncated__"] = truncated

    payload["event_type"] = event_type
    return payload


def _canonical(body: dict) -> str:
    return json.dumps(body, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _compute_hash(prev_hash: str, body: dict) -> str:
    return hashlib.sha256((prev_hash + _canonical(body)).encode("utf-8")).hexdigest()


def _scan_tail_state(path: Path) -> tuple[int, str]:
    """从文件尾部恢复 (last_seq, last_hash)，避免每次全量扫描。"""
    if not path.is_file():
        return 0, GENESIS_HASH
    try:
        size = path.stat().st_size
        if size == 0:
            return 0, GENESIS_HASH
        read_size = min(size, MAX_SEQ_SCAN_BYTES)
        with open(path, "rb") as f:
            f.seek(size - read_size)
            tail = f.read().decode(ENCODING_UTF8, "replace")
        lines = [ln for ln in tail.splitlines() if ln.strip().startswith("{")]
        if not lines:
            return 0, GENESIS_HASH
        # 最后一行可能是半条（写入中断），从后往前找第一条能解析的
        for line in reversed(lines):
            try:
                obj = json.loads(line)
            except Exception:
                continue
            return int(obj.get("seq") or 0), str(obj.get("hash") or GENESIS_HASH)
        return 0, GENESIS_HASH
    except Exception as exc:  # pragma: no cover - 磁盘异常
        logger.debug("[checkpoint] scan tail failed: {}", exc)
        return 0, GENESIS_HASH


def _ensure_state(path: Path) -> tuple[int, str]:
    """惰性初始化某项目的事件流尾部状态。"""
    key = str(path)
    if key not in _SEQ_CACHE:
        seq, h = _scan_tail_state(path)
        _SEQ_CACHE[key] = seq
        _HASH_CACHE[key] = h
    return _SEQ_CACHE[key], _HASH_CACHE[key]


def _reset_cache(path: Path | None = None) -> None:
    """清缓存（测试与外部改写文件后使用）。

    传目录时同时清掉该目录对应的事件流缓存；传 None 清全部。
    """
    if path is None:
        _SEQ_CACHE.clear()
        _HASH_CACHE.clear()
        return
    target = Path(path)
    keys = {str(target), str(events_path(target))}
    for key in keys:
        _SEQ_CACHE.pop(key, None)
        _HASH_CACHE.pop(key, None)


# ---------------------------------------------------------------------------
# 写入事件
# ---------------------------------------------------------------------------
# ---------------------------------------------------------------------------
# 上游重复上报去重
#
# LangGraph 的 astream_events 会把同一个工具的结束报两次：先报工具原始返回值
# （``{'status': 'ok', ...}`` 这种 repr），几十毫秒后再把结果包成 ToolMessage
# 的 ``content='{"status": "ok", ...}'`` 报第二遍。实测一轮 33 次调用会产生
# 66 条 tool_result，事件流和 checkpoint 体积直接翻倍。
#
# 只丢弃「ToolMessage 那一遍」。实测每次调用都是原始返回值先到、ToolMessage
# 紧随其后，所以 ToolMessage 出现时同名结果必然已经落过盘，丢它不丢信息。
# 同一工具连续调两次也不会误伤：第二次的原始返回值照样保留。
# 按工具名分别记时间，避免多个工具并发时"最近一条"被别的工具顶掉。
_DEDUPE_WINDOW_SEC = 60.0
_recent_results: dict[str, dict[str, float]] = {}

_MAX_FINGERPRINT_CHARS = 400


def _result_text(payload: dict) -> str:
    raw = payload.get("tool_result")
    if raw is None:
        return ""
    return raw if isinstance(raw, str) else repr(raw)


def _try_parse_result(text: str) -> Any:
    """把两种上报形态都解析成 Python 对象，解析不出来返回 None。"""
    t = text.strip()
    candidates = [t]
    if len(t) >= 2 and t[0] == t[-1] and t[0] in "'\"":
        candidates.insert(0, t[1:-1])
    for cand in candidates:
        try:
            return json.loads(cand)
        except Exception:
            pass
        try:
            return ast.literal_eval(cand)
        except Exception:
            pass
    return None


def _result_fingerprint(payload: dict) -> str:
    """给 tool_result 算一个指纹，用于日志与调试（不参与去重判定）。"""
    text = _result_text(payload).strip()
    if text.startswith("content="):
        text = text[len("content="):].strip()
    obj = _try_parse_result(text)
    if obj is not None:
        try:
            return json.dumps(obj, ensure_ascii=False, sort_keys=True)[:_MAX_FINGERPRINT_CHARS]
        except Exception:
            pass
    while "\\\\" in text:
        text = text.replace("\\\\", "\\")
    return " ".join(text.split())[:_MAX_FINGERPRINT_CHARS]


def _is_duplicate_tool_result(node_id: str, payload: dict) -> bool:
    """这条 tool_result 是否只是刚上报过的同一个结果的翻版。"""
    if not _result_text(payload).lstrip().startswith("content="):
        return False
    tool = str(payload.get("tool_name") or "")
    bucket = _recent_results.get(node_id)
    if not bucket or tool not in bucket:
        return False
    return time.monotonic() - bucket[tool] <= _DEDUPE_WINDOW_SEC


def _remember_tool_result(node_id: str, payload: dict) -> None:
    _recent_results.setdefault(node_id, {})[str(payload.get("tool_name") or "")] = time.monotonic()


def _reset_dedupe() -> None:
    """清掉去重状态（测试用）。"""
    _recent_results.clear()


def record_event(
    project_dir: str | Path,
    event_type: str,
    *,
    node_id: str = "",
    employee_id: str = "",
    content: Any = None,
    ts: str | None = None,
) -> Event | None:
    """追加一条事件。任何异常都被吞掉，绝不影响调用方主流程。

    ``ts`` 只在导入历史记录时才需要传：正常实时写入一律用当前时间，
    回填老项目时传原始时间戳，时间线才不会全挤在同一秒。
    """
    if not project_dir or not event_type:
        return None
    try:
        path = events_path(project_dir)
        with _LOCK:
            normalized = _normalize_payload(event_type, content)
            if event_type == "tool_result":
                if _is_duplicate_tool_result(node_id, normalized):
                    logger.debug(
                        "[checkpoint] 丢弃重复的 tool_result: node={} tool={}",
                        node_id,
                        normalized.get("tool_name"),
                    )
                    return None
                _remember_tool_result(node_id, normalized)
            last_seq, prev_hash = _ensure_state(path)
            seq = last_seq + 1
            body = {
                "seq": seq,
                "ts": ts or datetime.now().isoformat(),
                "type": event_type,
                "node_id": node_id,
                "employee_id": employee_id,
                "payload": normalized,
            }
            event_hash = _compute_hash(prev_hash, body)
            record = {
                **body,
                "prev_hash": prev_hash,
                "hash": event_hash,
            }
            path.parent.mkdir(parents=True, exist_ok=True)
            with open(path, "a", encoding=ENCODING_UTF8) as f:
                f.write(json.dumps(record, ensure_ascii=False) + "\n")
            _SEQ_CACHE[str(path)] = seq
            _HASH_CACHE[str(path)] = event_hash
        return Event(
            seq=seq,
            ts=body["ts"],
            type=event_type,
            node_id=node_id,
            employee_id=employee_id,
            payload=body["payload"],
            prev_hash=prev_hash,
            hash=event_hash,
        )
    except Exception as exc:  # pragma: no cover - 防御性
        logger.warning("[checkpoint] record_event failed ({}): {}", event_type, exc)
        return None


# ---------------------------------------------------------------------------
# 读取事件
# ---------------------------------------------------------------------------
def read_events(
    project_dir: str | Path,
    *,
    limit: int = 200,
    after_seq: int = 0,
    event_type: str | None = None,
    node_id: str | None = None,
) -> list[dict]:
    """读事件流。``limit`` 表示返回最近 N 条（过滤后）。"""
    path = events_path(project_dir)
    if not path.is_file():
        return []
    out: list[dict] = []
    try:
        with open(path, "r", encoding=ENCODING_UTF8) as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except Exception:
                    continue  # 跳过半条写入
                if obj.get("seq", 0) <= after_seq:
                    continue
                if event_type and obj.get("type") != event_type:
                    continue
                if node_id and obj.get("node_id") != node_id:
                    continue
                out.append(obj)
    except Exception as exc:  # pragma: no cover - 磁盘异常
        logger.debug("[checkpoint] read_events failed: {}", exc)
        return []
    if limit and len(out) > limit:
        out = out[-limit:]
    return out


def count_events(project_dir: str | Path) -> int:
    """事件总数（用于 UI 显示进度）。"""
    path = events_path(project_dir)
    if not path.is_file():
        return 0
    n = 0
    try:
        with open(path, "r", encoding=ENCODING_UTF8) as f:
            for line in f:
                if line.strip().startswith("{"):
                    n += 1
    except Exception:  # pragma: no cover
        return 0
    return n


def verify_chain(project_dir: str | Path) -> dict:
    """校验哈希链完整性 —— 用来证明"这份过程记录没被篡改/没丢链"。"""
    path = events_path(project_dir)
    if not path.is_file():
        return {"ok": False, "reason": "no_events", "checked": 0}
    prev = GENESIS_HASH
    checked = 0
    try:
        with open(path, "r", encoding=ENCODING_UTF8) as f:
            for idx, line in enumerate(f, 1):
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except Exception:
                    return {"ok": False, "reason": "bad_json", "at": idx, "checked": checked}
                body = {
                    "seq": obj.get("seq"),
                    "ts": obj.get("ts"),
                    "type": obj.get("type"),
                    "node_id": obj.get("node_id", ""),
                    "employee_id": obj.get("employee_id", ""),
                    "payload": obj.get("payload", {}),
                }
                if obj.get("prev_hash") != prev:
                    return {
                        "ok": False,
                        "reason": "prev_hash_mismatch",
                        "at": idx,
                        "checked": checked,
                    }
                if _compute_hash(prev, body) != obj.get("hash"):
                    return {
                        "ok": False,
                        "reason": "hash_mismatch",
                        "at": idx,
                        "checked": checked,
                    }
                prev = str(obj.get("hash"))
                checked += 1
    except Exception as exc:  # pragma: no cover
        return {"ok": False, "reason": f"io_error:{exc}", "checked": checked}
    return {"ok": True, "checked": checked, "head": prev}


# ---------------------------------------------------------------------------
# Checkpoint
# ---------------------------------------------------------------------------
def should_checkpoint(event_type: str) -> bool:
    return event_type in CHECKPOINT_TRIGGER_TYPES


def _maybe_commit_artifacts(project_dir: str | Path, node_id: str, tool_names: Iterable[str]) -> str | None:
    """只在有写文件类动作时尝试提交产物快照（幂等，无变化返回 None）。"""
    names = list(tool_names)
    if not any(any(h in (n or "").lower() for h in _ARTIFACT_TOOL_HINTS) for n in names):
        return None
    try:
        from onemancompany.core.iteration_git import commit_iteration

        return commit_iteration(Path(project_dir), f"checkpoint: node {node_id}")
    except Exception as exc:  # pragma: no cover - git 不可用时静默
        logger.debug("[checkpoint] commit artifacts failed: {}", exc)
        return None


def _collect_node_events(project_dir: str | Path, node_id: str, upto_seq: int) -> list[dict]:
    return [
        e
        for e in read_events(project_dir, limit=0, node_id=node_id)
        if int(e.get("seq") or 0) <= upto_seq
    ]


def snapshot_checkpoint(
    project_dir: str | Path,
    node_id: str,
    employee_id: str,
    event: Event | None,
) -> dict | None:
    """为某条事件落一个恢复点。失败静默。"""
    if event is None or not project_dir or not node_id:
        return None
    try:
        events = _collect_node_events(project_dir, node_id, event.seq)
        tool_names = [
            str((e.get("payload") or {}).get("tool_name") or "")
            for e in events
            if e.get("type") == "tool_call"
        ]
        tool_names = [n for n in tool_names if n]
        writes = [e for e in events if e.get("type") == "tool_result"]

        git_sha = _maybe_commit_artifacts(project_dir, node_id, tool_names)

        checkpoint = {
            "seq": event.seq,
            "ts": event.ts,
            "event_hash": event.hash,
            "node_id": node_id,
            "employee_id": employee_id,
            "trigger": event.type,
            "git_sha": git_sha,
            "tool_calls": tool_names,
            "tool_results": len(writes),
            "event_count": len(events),
            "last_tool": tool_names[-1] if tool_names else "",
        }

        out_dir = checkpoints_dir(project_dir)
        out_dir.mkdir(parents=True, exist_ok=True)
        target = out_dir / f"{event.seq:08d}.json"
        tmp = target.with_suffix(".json.tmp")
        with open(tmp, "w", encoding=ENCODING_UTF8) as f:
            json.dump(checkpoint, f, ensure_ascii=False, indent=2)
            f.flush()
        tmp.replace(target)
        return checkpoint
    except Exception as exc:  # pragma: no cover - 防御性
        logger.warning("[checkpoint] snapshot failed for node {}: {}", node_id, exc)
        return None


def list_checkpoints(
    project_dir: str | Path,
    *,
    node_id: str | None = None,
    limit: int = 50,
) -> list[dict]:
    """按 seq 倒序列出恢复点。"""
    out_dir = checkpoints_dir(project_dir)
    if not out_dir.is_dir():
        return []
    items: list[dict] = []
    try:
        files = sorted(out_dir.glob("*.json"), reverse=True)
        for path in files:
            try:
                with open(path, "r", encoding=ENCODING_UTF8) as f:
                    data = json.load(f)
            except Exception:
                continue
            if node_id and data.get("node_id") != node_id:
                continue
            items.append(data)
            if limit and len(items) >= limit:
                break
    except Exception as exc:  # pragma: no cover
        logger.debug("[checkpoint] list failed: {}", exc)
        return []
    return items


def latest_checkpoint(project_dir: str | Path, node_id: str | None = None) -> dict | None:
    items = list_checkpoints(project_dir, node_id=node_id, limit=1)
    return items[0] if items else None


# ---------------------------------------------------------------------------
# 分叉：从 checkpoint 生成重跑上下文
# ---------------------------------------------------------------------------
def _summarize_tool_call(payload: dict) -> str:
    name = str(payload.get("tool_name") or "")
    args = payload.get("tool_args")
    if isinstance(args, dict):
        # 只留前两个参数，避免摘要过长
        pairs = list(args.items())[:2]
        arg_txt = ", ".join(f"{k}={str(v)[:60]}" for k, v in pairs)
        return f"{name}({arg_txt})" if name else arg_txt
    if name:
        return name
    return str(payload.get("content") or "")[:120]


def build_resume_brief(
    project_dir: str | Path,
    node_id: str,
    seq: int,
) -> dict | None:
    """产出"从第 seq 步重跑"所需的上下文摘要。

    返回 ``None`` 表示找不到对应节点事件。
    """
    events = _collect_node_events(project_dir, node_id, seq)
    if not events:
        return None

    tool_lines: list[str] = []
    last_output = ""
    for e in events:
        payload = e.get("payload") or {}
        if e.get("type") == "tool_call":
            tool_lines.append(_summarize_tool_call(payload))
        elif e.get("type") == "llm_output":
            last_output = str(payload.get("content") or "")

    checkpoint = None
    cp_path = checkpoints_dir(project_dir) / f"{seq:08d}.json"
    if cp_path.is_file():
        try:
            with open(cp_path, "r", encoding=ENCODING_UTF8) as f:
                checkpoint = json.load(f)
        except Exception:
            checkpoint = None

    # 已完成动作最多保留最近 20 条，避免提示词膨胀
    shown = tool_lines[-20:]
    brief_parts = [f"你是重跑者。此前已完成 {len(tool_lines)} 步，无需重复："]
    if shown:
        brief_parts.append("已完成动作（按时间顺序）：")
        brief_parts.extend(f"  {i + 1}. {line}" for i, line in enumerate(shown))
    if len(tool_lines) > len(shown):
        brief_parts.insert(1, f"（更早的 {len(tool_lines) - len(shown)} 步已省略）")
    if last_output:
        brief_parts.append("上一步的产出摘要：")
        brief_parts.append(last_output[:1200])

    return {
        "node_id": node_id,
        "seq": seq,
        "checkpoint": checkpoint,
        "tool_calls": tool_lines,
        "tool_call_count": len(tool_lines),
        "last_output": last_output,
        "brief": "\n".join(brief_parts),
    }


def resume_prompt(brief: dict, correction: str = "") -> str:
    """把 brief + 纠正意见拼成新节点的任务描述。"""
    parts = [brief.get("brief") or ""]
    if correction.strip():
        parts.append("\n【上级纠正意见 —— 必须遵守】")
        parts.append(correction.strip())
    parts.append("\n从现在开始继续，只做剩下没做的事。不要重复已完成的步骤。")
    return "\n".join(p for p in parts if p)
