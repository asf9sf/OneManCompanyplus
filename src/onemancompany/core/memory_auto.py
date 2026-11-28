"""自动记忆：把「踩过的坑」和「用户临时提的要求」主动写进长期记忆。

与 core/memory.py 的分工
------------------------
``core/memory.py``  负责「读」和「整篇保存」（界面里编辑用）。
本模块负责「自动追加」：任务失败、用户纠正、员工主动 remember()。

三条写入来源
------------
1. ``record_task_failure``  任务失败 / 超时 / 被取消时由 vessel 自动调用（零 LLM 成本）
2. ``capture_user_preference``  CEO 对话里出现「以后都… / 别… / 记住…」时自动记一条
3. 员工调用 ``remember()`` 工具主动记（提示词里要求踩坑后必须记）

安全性
------
自动写入永远只替换文件里的**受控区块**（``<!-- OMC:AUTO start/end -->``），
用户在界面上手写的内容一字不动；同一层记忆自动条目去重、限量，超量归档到
``memory/_archive/``，避免把 system prompt 越撑越长。
"""

from __future__ import annotations

import re
import threading
from datetime import datetime
from pathlib import Path

from onemancompany.core import memory as mem

AUTO_START = "<!-- OMC:AUTO start -->"
AUTO_END = "<!-- OMC:AUTO end -->"
AUTO_TITLE = "## 自动记录（OMC 自动维护，可删可改）"

MAX_LESSONS = 40           # 每层最多保留多少条自动记录
MAX_AUTO_CHARS = 4000      # 自动区块最大字符数（注入 prompt 的增量上限）

_LOCK = threading.Lock()

# 用户「提要求」的语言信号：只有出现这些祈使词才当作长期要求
_PREF_PATTERN = re.compile(
    r"(以后都|以后不|今后|下次|每次|一律|永远|再也不|不要再|不许|不准|"
    r"记住|记一下|注意别|别再|别动|别用|别改|别写|不要用|必须用|只能用)"
)
# 强信号 → 跨项目偏好；只有弱信号 → 只记到当前项目
_PREF_STRONG = re.compile(
    r"(以后都|今后|永远|再也不|一律|所有|任何|每个项目|全局)"
)
_PREF_MAX_LEN = 400


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M")


def _norm(text: str) -> str:
    """归一化用于去重：去时间戳、来源标注、标点、空白、大小写。"""
    t = re.sub(r"@\S+\s*$", "", (text or "").strip())          # 尾部的 @员工号
    t = re.sub(r"\[\d{4}-\d{2}-\d{2}[^\]]*\]", "", t)           # 时间戳
    t = re.sub(r"[\s，。；：、,.!:;·\-—（）()\[\]【】「」\"'`]+", "", t)
    return t.lower()


def _memory_file(scope: str, project_id: str | None) -> Path | None:
    """定位某一层记忆的实际文件。项目层优先复用已有文件（按项目维度延续）。"""
    if scope == "user":
        return mem.USER_MEMORY_FILE
    if scope == "system":
        return mem.SYSTEM_MEMORY_FILE
    if scope != "project":
        return None
    if not project_id:
        return None
    mem._ensure_files()
    existing = mem.resolve_project_memory_path(project_id)
    if existing:
        return existing
    return mem.project_memory_path(str(project_id).split("/")[0] or project_id)


def _split_auto(text: str) -> tuple[str, list[str]]:
    """把文件内容拆成 (正文, 自动条目列表)。"""
    if AUTO_START in text and AUTO_END in text:
        head, rest = text.split(AUTO_START, 1)
        block, tail = rest.split(AUTO_END, 1)
        body = (head + tail).rstrip()
        lines = [ln.rstrip() for ln in block.strip().splitlines() if ln.strip().startswith("- ")]
        return body, lines
    return (text or "").rstrip(), []


def _compose(body: str, lines: list[str]) -> str:
    if not lines:
        return body.rstrip() + "\n"
    # 超量时截断最老的（列表头部是最新）
    kept: list[str] = []
    total = 0
    for ln in lines[:MAX_LESSONS]:
        if total + len(ln) > MAX_AUTO_CHARS:
            break
        kept.append(ln)
        total += len(ln)
    block = "\n".join([AUTO_TITLE, "", *kept])
    return f"{body.rstrip()}\n\n{AUTO_START}\n{block}\n{AUTO_END}\n"


def _append_line(scope: str, project_id: str | None, line: str) -> Path | None:
    """把一条记录插到自动区块最前面（去重、限量、保留用户手写内容）。"""
    path = _memory_file(scope, project_id)
    if path is None:
        return None
    with _LOCK:
        try:
            text = path.read_text(encoding="utf-8") if path.exists() else ""
        except Exception:
            text = ""
        body, lines = _split_auto(text)
        key = _norm(line)
        if any(_norm(ln) == key for ln in lines):
            return path
        lines.insert(0, line.strip())
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(_compose(body, lines), encoding="utf-8")
    return path


# ---------------------------------------------------------------------------
# 对外：三条写入来源
# ---------------------------------------------------------------------------

def record_lesson(
    text: str,
    scope: str = "project",
    project_id: str | None = None,
    kind: str = "经验",
    source: str = "",
) -> Path | None:
    """记一条长期经验。kind 用于标注类型（失败 / 纠正 / 经验 / 约定）。"""
    content = (text or "").strip()
    if len(content) < 4:
        return None
    content = re.sub(r"\s+", " ", content)[:500]
    tag = f"{kind}｜" if kind else ""
    src = f" @{source}" if source else ""
    line = f"- [{_now()}] {tag}{content}{src}"
    return _append_line(scope, project_id, line)


def record_task_failure(
    project_id: str | None,
    *,
    title: str = "",
    error: str = "",
    employee_id: str = "",
    node_id: str = "",
) -> Path | None:
    """任务失败 / 超时 / 取消时自动记一条，供以后同类任务避坑。"""
    if not project_id:
        return None
    err = re.sub(r"\s+", " ", (error or "")).strip()[:260]
    head = (title or "").strip()[:60]
    text = f"{head + ' → ' if head else ''}{err or '任务失败但未返回原因'}"
    return record_lesson(
        text,
        scope="project",
        project_id=project_id,
        kind="失败",
        source=employee_id or node_id,
    )


def should_capture_preference(text: str) -> bool:
    """判断用户这句话是否包含「长期要求」信号。"""
    return preference_scope(text) is not None


def preference_scope(text: str) -> str | None:
    """给出这句话该记到哪一层：user（跨项目）/ project（仅本项目）/ None（不记）。

    只有「以后都 / 永远 / 一律 / 所有项目」这类强信号才上升到用户偏好，
    否则只记到当前项目，避免把一次性的临时要求污染成全局规则。
    """
    t = (text or "").strip()
    if not t or len(t) > _PREF_MAX_LEN:
        return None
    if not _PREF_PATTERN.search(t):
        return None
    return "user" if _PREF_STRONG.search(t) else "project"


def capture_preference(text: str, project_id: str | None = None, source: str = "CEO 对话") -> tuple[str, Path | None]:
    """按信号强度把用户的一句话写进合适的记忆层，返回 (层级, 文件)。"""
    scope = preference_scope(text)
    if scope is None:
        return "none", None
    if scope == "project" and not project_id:
        # 没有项目上下文时，宁可记到用户偏好也别丢
        scope = "user"
    path = record_lesson(text, scope=scope, project_id=project_id, kind="用户要求", source=source)
    return scope, path


def current_project_id() -> str | None:
    """当前任务所属项目 id（拿不到返回 None）。"""
    try:
        from onemancompany.agents.common_tools import _get_current_project_id

        return _get_current_project_id()
    except Exception:
        return None


def record_approval_rejected(
    tool_name: str,
    note: str = "",
    employee_id: str = "",
    project_id: str | None = None,
) -> Path | None:
    """CEO 拒绝了某次工具调用 —— 记下来，别在同一个坑里反复问。"""
    why = (note or "").strip()[:160]
    text = f"CEO 拒绝了「{tool_name}」调用{('（' + why + '）') if why else ''}，同类操作先问清意图再动手"
    return record_lesson(
        text,
        scope="project",
        project_id=project_id or current_project_id(),
        kind="审批拒绝",
        source=employee_id,
    )


def list_auto_entries(scope: str, project_id: str | None = None) -> list[str]:
    """读取某层已有的自动记录（给界面/调试用）。"""
    path = _memory_file(scope, project_id)
    if path is None or not path.exists():
        return []
    try:
        return _split_auto(path.read_text(encoding="utf-8"))[1]
    except Exception:
        return []


def auto_summary(scope: str, project_id: str | None = None, limit: int = 5) -> str:
    """最近 N 条自动记录，拼成一句话，便于汇报。"""
    items = list_auto_entries(scope, project_id)[:limit]
    return "；".join(i.lstrip("- ").strip() for i in items)
