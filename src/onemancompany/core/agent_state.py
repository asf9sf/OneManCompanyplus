"""LangGraph 检查点：让员工任务能从断点续跑，而不是换个人重讲一遍。

背景
----
``BaseAgentRunner`` 一直用 ``create_react_agent(model, tools)`` 构建图，从没接
``checkpointer``。后果是：一次执行崩了/被中断，消息状态就没了，只能靠
``resume_prompt()`` 把过程重述成一段话塞给员工 —— 那是"看笔记接手"，不是
"从断点继续"。LangGraph 本身支持把图状态持久化到 SQLite，接上就有工具调用
粒度的真实回放。

设计取舍
--------
* 默认**每次执行一个新 thread**，行为跟以前完全一致；只有显式 ``bind_resume``
  过的节点才复用上一轮的 thread（分叉重跑时带纠正意见继续）。
* 数据库与 thread 登记表都落在 ``DATA_ROOT/runtime`` 下（F 盘），不写 C 盘。
* 任何一步失败都退化成 ``None``（＝不启用检查点），不让检查点把主流程拖死。
* ``OMC_AGENT_STATE=0`` 可整体关掉。
"""

from __future__ import annotations

import json
import os
import uuid
from pathlib import Path
from typing import Any

from loguru import logger

THREADS_KEY = "threads"
RESUME_KEY = "resume"
REGISTRY_FILENAME = "agent_threads.json"
DB_FILENAME = "agent_state.sqlite"
MAX_REGISTRY_ENTRIES = 2000
BUSY_TIMEOUT_MS = 5000
ENV_DISABLE = "OMC_AGENT_STATE"
_FALSEY = {"0", "false", "off", "no"}


def enabled() -> bool:
    """检查点是否启用（默认开）。"""
    return os.environ.get(ENV_DISABLE, "1").strip().lower() not in _FALSEY


def _runtime_dir() -> Path:
    from onemancompany.core.config import DATA_ROOT

    return Path(DATA_ROOT) / "runtime"


def state_db_path() -> Path:
    return _runtime_dir() / DB_FILENAME


def registry_path() -> Path:
    return _runtime_dir() / REGISTRY_FILENAME


def new_thread_id() -> str:
    return uuid.uuid4().hex


# ---------------------------------------------------------------------------
# thread 登记表（node_id → thread_id）
# ---------------------------------------------------------------------------


def _load_registry() -> dict[str, dict[str, str]]:
    path = registry_path()
    try:
        if not path.exists():
            return {THREADS_KEY: {}, RESUME_KEY: {}}
        data = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            return {THREADS_KEY: {}, RESUME_KEY: {}}
        data.setdefault(THREADS_KEY, {})
        data.setdefault(RESUME_KEY, {})
        return data
    except Exception as exc:  # pragma: no cover - 防御性
        logger.debug("[agent-state] registry unreadable: {}", exc)
        return {THREADS_KEY: {}, RESUME_KEY: {}}


def _save_registry(data: dict[str, dict[str, str]]) -> None:
    path = registry_path()
    threads = data.get(THREADS_KEY) or {}
    if len(threads) > MAX_REGISTRY_ENTRIES:
        # 只保留最近写入的一批，避免无限膨胀
        keep = list(threads.items())[-MAX_REGISTRY_ENTRIES:]
        data[THREADS_KEY] = dict(keep)
    resume = data.get(RESUME_KEY) or {}
    threads = set(data[THREADS_KEY])
    data[RESUME_KEY] = {k: v for k, v in resume.items() if v in threads}
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(path)
    except Exception as exc:  # pragma: no cover - 防御性
        logger.warning("[agent-state] registry write failed: {}", exc)


def record_thread(node_id: str, thread_id: str) -> None:
    """登记某个节点这次用的 thread。"""
    node_id = (node_id or "").strip()
    thread_id = (thread_id or "").strip()
    if not node_id or not thread_id:
        return
    data = _load_registry()
    # 重新插入以维持"最后写入在末尾"的顺序
    data[THREADS_KEY].pop(node_id, None)
    data[THREADS_KEY][node_id] = thread_id
    _save_registry(data)


def thread_for(node_id: str) -> str:
    """某节点上一轮用过的 thread（没有则空串）。"""
    return str((_load_registry().get(THREADS_KEY) or {}).get(node_id or "") or "")


def bind_resume(node_id: str, source_node_id: str) -> bool:
    """把新节点绑到源节点：执行时复用源节点那条 thread。

    返回是否绑定成功（源节点没跑过就没有 thread 可复用）。
    """
    source_thread = thread_for(source_node_id)
    if not source_thread:
        return False
    data = _load_registry()
    data[RESUME_KEY][node_id] = source_node_id
    _save_registry(data)
    return True


def resume_source(node_id: str) -> str:
    return str((_load_registry().get(RESUME_KEY) or {}).get(node_id or "") or "")


def clear_resume(node_id: str) -> None:
    data = _load_registry()
    if data[RESUME_KEY].pop(node_id or "", None) is not None:
        _save_registry(data)


def resolve_thread_id(node_id: str) -> str:
    """决定这次执行该用哪条 thread，并登记下来。

    * 绑过 resume → 复用源节点的 thread（真正接着上次的状态跑）
    * 否则 → 新 thread（老行为）
    """
    if node_id:
        source = resume_source(node_id)
        if source:
            inherited = thread_for(source)
            if inherited:
                record_thread(node_id, inherited)
                return inherited
    tid = new_thread_id()
    if node_id:
        record_thread(node_id, tid)
    return tid


# ---------------------------------------------------------------------------
# checkpointer
# ---------------------------------------------------------------------------


async def acquire() -> Any:
    """给一次执行拿一个 checkpointer；不可用时返回 None（退化为旧行为）。"""
    if not enabled():
        return None
    try:
        import aiosqlite
        from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

        path = state_db_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        conn = await aiosqlite.connect(str(path))
        # 多个员工并发跑时会同时写同一个库：给锁等待留余量，别一撞就 SQLITE_BUSY
        await conn.execute(f"PRAGMA busy_timeout={BUSY_TIMEOUT_MS}")
        saver = AsyncSqliteSaver(conn)
        setup = getattr(saver, "setup", None)
        if callable(setup):
            await setup()
        return saver
    except Exception as exc:
        logger.warning("[agent-state] checkpointer unavailable, running stateless: {}", exc)
        return None


async def release(saver: Any) -> None:
    """释放 checkpointer 持有的连接。"""
    if saver is None:
        return
    try:
        conn = getattr(saver, "conn", None)
        if conn is not None:
            await conn.close()
    except Exception as exc:  # pragma: no cover - 防御性
        logger.debug("[agent-state] release failed: {}", exc)


def reset_for_tests() -> None:
    """测试用：清掉登记表（不动 sqlite 文件）。"""
    try:
        path = registry_path()
        if path.exists():
            path.unlink()
    except Exception as exc:  # pragma: no cover
        logger.debug("[agent-state] reset skipped: {}", exc)
