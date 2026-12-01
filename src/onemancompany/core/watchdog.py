"""过程监护：在员工敲代码的过程中，实时判断「方向对不对、有没有漏东西」。

与 transparency.py 的分工
--------------------------
- transparency.py：任务**结束后**，从长汇报里提取结论性信号（卡点/决策/建议）。
- watchdog.py（本模块）：任务**进行中**，从执行轨迹里识别过程性问题，
  让用户在方向跑偏的早期就能察觉，而不是等交付了才发现不对。

数据源说明（重要）
------------------
**首选** `{project_dir}/runtime/events.jsonl`（由 checkpoint 模块写入）：结构化真值，
`payload.tool_name` / `payload.tool_args` / `payload.tool_result` 都是规整字段，
不必再靠正则从字符串里抠参数。

历史上 OMC 有两套日志，落点不同：
1. **agent loop（subprocess）**：`{project_dir}/debug_trace.jsonl`，每行一次完整对话，
   含 node_id 与 messages（assistant 的 tool_calls + tool 的结果）。
2. **vessel 直跑**：`{project_dir}/nodes/<id>/execution.log`（JSONL），
   content 是 "tool_name({...})" 字面量字符串。

这两套仍作为**回退**保留：老项目（事件流上线前）没有 events.jsonl，
不兼容就看不到任何过程数据。新项目一律走事件流，判断基准从"字符串解析"
变成"结构化字段"，误判率随之下降。

三类过程问题
------------
1. **方向**（direction）：交付物与需求形态不符 —— 要单文件却拆成多个、
   要做网页却没写 HTML、同一文件反复推翻重写。
2. **遗漏**（gap）：需求里的关键要素在产物中找不到落点。
3. **空转**（stuck）：工具反复报错、大量读取零产出。

设计原则
--------
宁可漏报，不可误报。用户看到"方向错了"会立刻打断，误报的代价远高于漏报。
因此只判断**能被字符串验证**的事实，并附原文片段供用户自己复核；
语义类要求（"界面美观"）一律不判断。
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any, Dict, List, Tuple

from loguru import logger

# --- 工具归类 ---------------------------------------------------------------
# 注意：不能用 patch/save 这类宽泛词，否则 dispatch_child 会被误判成写文件。
WRITE_TOOLS = {"write", "write_file", "create_file", "edit", "edit_file",
               "apply_patch", "str_replace_editor", "create"}
READ_TOOLS = {"read", "read_file", "ls", "list_dir", "glob", "grep", "grep_search",
              "cat", "view", "read_node_detail", "search"}
# 派活/管理类：不是产出代码，不参与"写了几个文件"的统计
ADMIN_TOOLS = {"dispatch_child", "set_project_budget", "set_project_name",
               "list_colleagues", "report_to_ceo", "accept_child", "reject_child",
               "create_task", "update_task"}

SHELL_TOOLS = {"bash", "shell", "exec", "run_command", "terminal", "execute"}

CODE_EXT = re.compile(r"\.(html?|css|js|mjs|cjs|ts|tsx|jsx|vue|py|go|rs|java|kt)$", re.I)

# 失败判断：只认工具结果**自身的**状态字段，不在正文里搜关键词。
# 教训：任务描述里天然会写"超时怎么办/失败如何处理"，在全文里搜关键词
# 会把 dispatch_child 的正常返回全部误判成失败（实测 39 次假警报）。
_RESULT_FAIL_PAT = re.compile(
    r"""^\s*\{?\s*["']?(?:status|ok|success)["']?\s*:\s*["']?(?:error|failed|false)["']?""",
    re.I,
)
_RESULT_FAIL_TEXT = re.compile(
    r"^(Command failed|Permission denied|command not found|No such file or directory|"
    r"Traceback \(most recent call last\))",
    re.I,
)
# 明确表示"调用成功"的返回，直接排除
_RESULT_OK_PAT = re.compile(r"""^\s*\{?\s*["']?status["']?\s*:\s*["']?(?:ok|success|dispatched)""", re.I)

# --- 需求要素 ---------------------------------------------------------------
# (要素名, 需求正则, 产物应出现的候选词, 是否高优先级)
FEATURE_PATTERNS: List[Tuple[str, str, List[str], bool]] = [
    ("单文件", r"__NEVER_IN_TEXT__", [], True),   # 由 _check_direction 单独按文件数判断
    ("专注时长", r"(\d+)\s*分钟专注|专注\s*(\d+)\s*分钟", ["25", "FOCUS"], True),
    ("休息时长", r"(\d+)\s*分钟休息|休息\s*(\d+)\s*分钟|短休息", ["5", "BREAK", "REST"], True),
    ("开始/暂停", r"开始.{0,4}暂停|start.{0,6}pause", ["start", "pause", "开始", "暂停"], False),
    ("重置", r"重置|复位|reset", ["reset", "重置"], False),
    ("轮次计数", r"轮次|番茄数|完成.{0,4}计数", ["count", "轮次", "round", "session"], True),
    ("浏览器通知", r"通知|提醒|notification", ["Notification", "notify", "通知", "提醒"], True),
    ("中文界面", r"简体中文|中文界面|lang=\"zh", ["lang=\"zh", "中文", "zh-CN"], False),
    ("README", r"README|说明文档|使用说明", ["README"], False),
]

_PATH_KEYS = ("file_path", "path", "dir_path", "file", "filename", "target")


def _dig_path(args: Any) -> str:
    """从工具参数里挖出被操作的文件路径。"""
    if isinstance(args, dict):
        for k in _PATH_KEYS:
            v = args.get(k)
            if isinstance(v, str) and v.strip():
                return v.strip()
        for v in args.values():
            if isinstance(v, (dict, str)):
                p = _dig_path(v)
                if p:
                    return p
    elif isinstance(args, str):
        m = re.search(r"""['"]?(?:file_path|path|dir_path)['"]?\s*[:=]\s*['"](.+?)['"]""", args, re.S)
        if m:
            return m.group(1)
    return ""


def _norm_tool(name: str) -> str:
    """工具名归一：去掉命名空间前缀、统一小写。"""
    n = (name or "").strip().lower()
    if "." in n:
        n = n.rsplit(".", 1)[-1]
    return n


def _parse_literal_call(content: Any) -> Tuple[str, dict]:
    """解析 execution.log 里的 "tool_name({...})" 字面量。"""
    if isinstance(content, dict):
        return _norm_tool(str(content.get("tool_name") or "")), (content.get("tool_args") or {})
    s = str(content or "")
    m = re.match(r"\s*([A-Za-z_][\w.]*)\s*\((.*)\)\s*$", s, re.S)
    if not m:
        return "", {}
    name, raw = m.group(1), m.group(2).strip()
    if not raw:
        return _norm_tool(name), {}
    for parser in (json.loads,):
        try:
            val = parser(raw)
            return _norm_tool(name), val if isinstance(val, dict) else {}
        except Exception:
            pass
    try:
        import ast
        val = ast.literal_eval(raw)
        return _norm_tool(name), val if isinstance(val, dict) else {}
    except Exception:
        p = _dig_path(raw)
        return _norm_tool(name), ({"file_path": p} if p else {})


# --- 数据读取：两套日志合并 --------------------------------------------------

def _read_execution_log(log_path: Path) -> List[Dict[str, Any]]:
    """读 nodes/<id>/execution.log，tool_result 去重（同一条会写两遍）。"""
    out: List[Dict[str, Any]] = []
    if not log_path.exists():
        return out
    try:
        raw = log_path.read_text(encoding="utf-8", errors="replace")
    except Exception:
        return out
    seen: set[str] = set()
    for line in raw.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            d = json.loads(line)
        except Exception:
            continue
        t = str(d.get("type") or "")
        c = d.get("content")
        if t == "tool_result":
            key = str(c)[:300]
            if key in seen:
                continue
            seen.add(key)
        out.append({"type": t, "content": c, "ts": d.get("ts", "")})
    return out


def _read_debug_trace(trace_path: Path, node_id: str = "") -> List[Dict[str, Any]]:
    """读 debug_trace.jsonl，转成统一的 tool_call / tool_result 事件流。

    该文件每行是一次完整对话：messages 里 assistant 带 tool_calls、
    紧随其后的 role=tool 是结果。参数在 function.arguments（JSON 字符串）。
    """
    out: List[Dict[str, Any]] = []
    if not trace_path.exists():
        return out
    try:
        lines = trace_path.read_text(encoding="utf-8", errors="replace").splitlines()
    except Exception:
        return out

    for line in lines:
        line = line.strip()
        if not line:
            continue
        try:
            rec = json.loads(line)
        except Exception:
            continue
        if node_id and str(rec.get("node_id") or "") != node_id:
            continue
        msgs = rec.get("messages") or []
        if not isinstance(msgs, list):
            continue
        # 一次对话内，按顺序还原：tool_calls → 对应的 tool 结果
        pending: List[dict] = []
        for m in msgs:
            if not isinstance(m, dict):
                continue
            for tc in (m.get("tool_calls") or []):
                fn = tc.get("function") or {}
                name = _norm_tool(fn.get("name") or tc.get("name") or "")
                raw_args = fn.get("arguments")
                args: Any = {}
                if isinstance(raw_args, str):
                    try:
                        args = json.loads(raw_args)
                    except Exception:
                        args = raw_args
                elif isinstance(raw_args, dict):
                    args = raw_args
                pending.append({"name": name, "path": _dig_path(args), "raw": args})
                out.append({"type": "tool_call", "tool": name,
                            "path": _dig_path(args), "args": args, "ts": rec.get("ts", "")})
            # role=tool 的结果依次对应前面待配对的调用
            if str(m.get("role") or m.get("type") or "") == "tool":
                content = m.get("content")
                if isinstance(content, list):
                    content = " ".join(str(x) for x in content)
                name = ""
                if pending:
                    name = pending.pop(0).get("name", "")
                out.append({"type": "tool_result", "tool": name,
                            "content": str(content or ""), "ts": rec.get("ts", "")})
    return out


_EVENT_CACHE: Dict[str, Tuple[tuple, List[Dict[str, Any]]]] = {}
_EVENT_CACHE_MAX = 64


def _reset_event_cache() -> None:
    """清掉事件文件缓存（测试用）。"""
    _EVENT_CACHE.clear()


def _payload_text(payload: Dict[str, Any]) -> str:
    """取 tool_result 的文本形态——可能是字符串，也可能是已经解析好的对象。"""
    raw = payload.get("tool_result")
    if raw is None:
        return ""
    return raw if isinstance(raw, str) else str(raw)


def _load_raw_events(project_dir: str | Path) -> List[Dict[str, Any]]:
    """读事件流原始记录，按 (文件大小, mtime) 缓存。

    看板是 3 秒轮询，一轮要读 7 个节点；不缓存的话同一份文件会被重复
    解析 7 次，项目跑久了会明显变卡。
    """
    try:
        from onemancompany.core import checkpoint as _ckpt

        path = _ckpt.events_path(project_dir)
        if not path.is_file():
            return []
        try:
            st = path.stat()
            stamp: tuple | None = (st.st_size, st.st_mtime_ns)
        except OSError:
            stamp = None
        key = str(path)
        if stamp is not None:
            cached = _EVENT_CACHE.get(key)
            if cached is not None and cached[0] == stamp:
                return cached[1]
        raw = _ckpt.read_events(project_dir, limit=0)
        if stamp is not None:
            if len(_EVENT_CACHE) >= _EVENT_CACHE_MAX:
                # 服务长跑会看很多项目，缓存不设上限会一直涨
                for old in list(_EVENT_CACHE)[: _EVENT_CACHE_MAX // 2]:
                    _EVENT_CACHE.pop(old, None)
            _EVENT_CACHE[key] = (stamp, raw)
        return raw
    except Exception as exc:
        logger.debug("[watchdog] 事件流读取失败，回退旧日志: {}", exc)
        return []


def _read_unified_events(project_dir: str | Path, node_id: str) -> List[Dict[str, Any]]:
    """从 events.jsonl 读结构化事件，按「一次调用配一条结果」去重。

    为什么要去重：LangGraph 的 ``astream_events`` 会把同一个工具结果报两遍——
    先报原始返回值（Python repr），紧接着再包成 ToolMessage 的 ``content=``
    字符串报一次。早期版本的事件流两遍都落盘，于是「调用 47 次」会配出
    「结果 94 条」。若直接拿去数「失败了几次」，报警阈值会被凭空放大一倍。

    配对规则：结果按工具名匹配待配对的调用；匹配不上的就是重复上报，丢掉。
    """
    raw = _load_raw_events(project_dir)
    if not raw:
        return []

    out: List[Dict[str, Any]] = []
    pending: List[str] = []
    completed: set[str] = set()
    for ev in raw:
        if ev.get("node_id") != node_id:
            continue
        et = str(ev.get("type") or "")
        payload = ev.get("payload")
        if not isinstance(payload, dict):
            payload = {}
        ts = ev.get("ts", "")

        if et == "tool_call":
            name = _norm_tool(str(payload.get("tool_name") or ""))
            args = payload.get("tool_args")
            if not isinstance(args, dict) or not name:
                lit_name, lit_args = _parse_literal_call(payload.get("content"))
                name = name or lit_name
                if not isinstance(args, dict):
                    args = lit_args
            pending.append(name)
            out.append({"type": "tool_call", "tool": name,
                        "path": _dig_path(args), "args": args, "ts": ts})

        elif et == "tool_result":
            name = _norm_tool(str(payload.get("tool_name") or ""))
            if not name and pending:
                name = pending.pop(0)
                completed.add(name)
            elif name and name in pending:
                pending.remove(name)
                completed.add(name)
            elif pending or name in completed:
                continue  # 匹配不上 = 同一结果的第二遍上报
            else:
                completed.add(name)
            out.append({"type": "tool_result", "tool": name,
                        "content": _payload_text(payload), "ts": ts})
    return out


def collect_events(project_dir: str | Path, node_id: str) -> List[Dict[str, Any]]:
    """取某节点的工具事件流：优先统一事件流，老项目回退到两套旧日志。"""
    pdir = Path(project_dir)

    unified = _read_unified_events(pdir, node_id)
    if unified:
        return unified

    events: List[Dict[str, Any]] = []

    # execution.log 是结构化事件（含 tool_call 字面量与结果）
    for e in _read_execution_log(pdir / "nodes" / node_id / "execution.log"):
        if e["type"] == "tool_call":
            name, args = _parse_literal_call(e.get("content"))
            events.append({"type": "tool_call", "tool": name,
                           "path": _dig_path(args), "args": args, "ts": e.get("ts", "")})
        elif e["type"] == "tool_result":
            events.append({"type": "tool_result", "tool": "",
                           "content": str(e.get("content") or ""), "ts": e.get("ts", "")})

    # debug_trace 覆盖 agent loop（真正敲代码的那套）
    trace = _read_debug_trace(pdir / "debug_trace.jsonl", node_id)
    if trace:
        have_calls = {(e.get("tool"), e.get("path")) for e in events if e["type"] == "tool_call"}
        merged = list(events)
        for e in trace:
            if e["type"] == "tool_call" and (e.get("tool"), e.get("path")) in have_calls:
                continue
            merged.append(e)
        events = merged
    return events


# --- 方向判断 ---------------------------------------------------------------

_EXEC_PAT = re.compile(r"实现|开发|编码|编写|搭建|落地|重构|修复|写.{0,6}(代码|页面|文件)", re.I)
_NON_EXEC_PAT = re.compile(r"验收|复核|评审|审核|核查|派发|分派|拆解|调研|规划|台账|汇总|总结|报告", re.I)
# 产物形态：写进正文任何位置都说明这个任务要动手产出
_PRODUCT_PAT = re.compile(r"单文件|index\.html|网页|页面|\.html|\.css|\.js|应用|小程序|网站", re.I)
# 判断"这是谁的任务"只看主旨区，不看全文
_HEAD_CHARS = 400


def _is_executor_task(requirement: str) -> bool:
    """这个节点是不是「动手产出」的任务（相对审核/派活/写文档）。

    判定不能要求必须出现"开发/实现"动词 —— 需求常常只是名词短语
    （"番茄钟网页应用：单文件 index.html"），那样会把真实执行岗误判成非执行岗。
    改为：只要没被明确标记为审核/派活/文档类，且有产出迹象，就算执行岗。

    只读开头一段（``_HEAD_CHARS``）：评审节点的描述会把下游子任务的需求与
    验收标准整段抄进来，动辄两万字，全文匹配必然捞到"写入文件"这类动词，
    于是评审岗被判成执行岗，然后被报「读了很多次却不动手」——实测真发生过。
    """
    req = requirement or ""
    if not req:
        return False
    # 系统生成的故障通知不是人下的任务，不参与方向判断
    if req.lstrip().startswith("[Child Task Failure]") or "child tasks have failed" in req[:200]:
        return False
    head = req[:_HEAD_CHARS]
    if _NON_EXEC_PAT.search(head) and not _EXEC_PAT.search(head):
        return False
    # 提到具体产物形态，视为动手任务
    if _PRODUCT_PAT.search(head):
        return True
    return bool(_EXEC_PAT.search(head))


def _check_direction(requirement: str, ops: List[Dict[str, Any]],
                     project_dir: Path | None = None) -> List[Dict[str, Any]]:
    issues: List[Dict[str, Any]] = []
    if not requirement or not ops:
        return issues

    # 前置：这个节点本身是不是"写代码"的任务？
    # 验收/评审/派活/写文档的节点不该被考核"有没有写 HTML"，
    # 否则把项目总需求套到每个节点上，必然全量误报。
    is_executor = _is_executor_task(requirement)

    # 只统计"真正写文件"的动作，排除派活/管理工具
    writes = [o for o in ops if o["type"] == "tool_call"
              and o.get("tool") in WRITE_TOOLS and o.get("path")]
    code_files: List[str] = []
    for w in writes:
        p = w["path"]
        if CODE_EXT.search(p) and p not in code_files:
            code_files.append(p)

    wants_single = re.search(r"单文件|单一文件|单个文件|single[- ]file", requirement, re.I)
    if wants_single and len(code_files) > 2 and is_executor:
        issues.append({
            "kind": "direction", "severity": "high",
            "title": "需求要单文件，却拆成了多个文件",
            "detail": f"需求写明「单文件」，实际写了 {len(code_files)} 个代码文件："
                      + "、".join(Path(f).name for f in code_files[:6]),
            "evidence": "、".join(Path(f).name for f in code_files[:6]),
            "advice": "确认交付形式是否真是单文件；是的话多余文件需合并回主文件。",
        })

    # 只认「任务目标」里的网页要求：需求里常有"产品是XX、风格是XX"的背景段落，
    # 把背景里的"页面"当成交付要求，会让美术/脚本/测试岗全部误报。
    goal = requirement
    m_goal = re.search(r"(?:唯一目标|本任务|目标|交付物|要求)[：:]\s*(.{0,200})", requirement, re.S)
    if m_goal:
        goal = m_goal.group(1)
    wants_web_goal = re.search(r"网页|页面|html|前端|界面", goal, re.I)
    has_html = any(re.search(r"\.html?$", f, re.I) for f in code_files)
    # 若任务本身就是产出文档/规格稿，写 .md 是正常交付，不算方向跑偏
    doc_task = re.search(r"规格|文档|方案|设计稿|说明|SPEC|spec|评审|台账|报告", requirement)
    only_docs = bool(writes) and all(re.search(r"\.(md|markdown|txt|ya?ml|json)$", w["path"], re.I)
                                     for w in writes)
    # 写的是脚本/图片/资源，属于该岗位的正常交付形态
    script_delivery = bool(writes) and all(
        re.search(r"\.(py|sh|ps1|bat|png|jpe?g|svg|webp|gif|wav|mp3|json|ya?ml|md|txt)$", w["path"], re.I)
        for w in writes)
    # 返工/迭代任务：工作区里本来就有 HTML，改源码不算"没写 HTML"
    has_html_in_workspace = False
    if project_dir is not None and project_dir.is_dir():
        try:
            for f in project_dir.rglob("*.html"):
                if "nodes" not in f.parts:
                    has_html_in_workspace = True
                    break
        except Exception:
            pass
    is_rework = re.search(r"返工|返修|迭代|修正|优化|调整|改一下|issue_", requirement, re.I)
    if wants_web_goal and writes and not has_html and is_executor \
            and not (doc_task and only_docs) and not script_delivery \
            and not has_html_in_workspace and not is_rework:
        issues.append({
            "kind": "direction", "severity": "high",
            "title": "要做网页，但没有写 HTML",
            "detail": "需求提到网页/界面，但过程中没有产生任何 .html 文件，方向可能跑偏。",
            "evidence": "、".join(Path(f).name for f in code_files[:5]) or "无代码文件产出",
            "advice": "检查它是不是在写脚本或文档；必要时打断纠正。",
        })

    recount: Dict[str, int] = {}
    # 只统计全量重写（write/create），edit 是小幅修改，正常开发里改多次很合理
    for w in writes:
        if w.get("tool") not in ("write", "write_file", "create_file", "create"):
            continue
        p = w["path"]
        recount[p] = recount.get(p, 0) + 1
    for p, n in recount.items():
        if n >= 5:
            issues.append({
                "kind": "direction", "severity": "medium",
                "title": f"同一个文件被重写 {n} 次",
                "detail": f"{Path(p).name} 反复写入 {n} 次，通常说明前期没想清楚、边写边推翻。",
                "evidence": Path(p).name,
                "advice": "看每次重写的差异；必要时要求它先给方案再动手。",
            })
            break
    return issues


# --- 遗漏判断 ---------------------------------------------------------------

def _check_gaps(requirement: str, artifact_text: str,
                writes: List[Dict[str, Any]] | None = None) -> List[Dict[str, Any]]:
    issues: List[Dict[str, Any]] = []
    if not requirement or not artifact_text:
        return issues
    # 文档/评审类节点不检查功能要素，它们不负责实现
    if re.search(r"验收|复核|评审|审核|核查|台账|汇总|总结|报告|规格|设计稿|SPEC", requirement, re.I):
        return issues
    # 压根没写代码的节点（派活/调研）不考核功能要素
    if writes is not None and not writes:
        return issues
    low = artifact_text.lower()

    for label, req_pat, candidates, important in FEATURE_PATTERNS:
        if not re.search(req_pat, requirement, re.I):
            continue
        if any(str(c).lower() in low for c in candidates):
            continue
        issues.append({
            "kind": "gap", "severity": "high" if important else "medium",
            "title": f"需求里的「{label}」在产物里没找到",
            "detail": f"需求明确提到「{label}」，但在产物中检索不到对应实现"
                      f"（查过：{'、'.join(c if len(c) < 12 else c[:12] for c in candidates[:3])}）。",
            "evidence": label,
            "advice": "确认是用别的方式实现了，还是真漏了；真漏了让它在交付前补上。",
        })
    return issues


# --- 空转判断 ---------------------------------------------------------------

def _is_failed_result(text: str) -> bool:
    """判断一次工具调用是否真的失败。

    只看结果开头自身的状态，不在长文本里搜关键词 —— 否则任务描述里的
    "超时/失败"会把正常返回也拖下水。
    """
    t = (text or "").lstrip()
    if not t:
        return False
    if _RESULT_OK_PAT.match(t):
        return False
    if _RESULT_FAIL_PAT.match(t):
        return True
    if _RESULT_FAIL_TEXT.match(t):
        return True
    # bash 的退出码标记
    if re.search(r"exit code [1-9]\d*\s*$", t[:200]):
        return True
    return False


def _check_stuck(ops: List[Dict[str, Any]], requirement: str = "") -> List[Dict[str, Any]]:
    issues: List[Dict[str, Any]] = []
    if not ops:
        return issues
    is_executor = _is_executor_task(requirement)

    fails = 0
    samples: List[str] = []
    for o in ops:
        if o["type"] != "tool_result":
            continue
        text = str(o.get("content") or "")
        if _is_failed_result(text):
            fails += 1
            if len(samples) < 2:
                samples.append(re.sub(r"\s+", " ", text)[:110])

    if fails >= 3:
        issues.append({
            "kind": "stuck", "severity": "high" if fails >= 6 else "medium",
            "title": f"工具失败 {fails} 次",
            "detail": "执行中反复报错，可能是环境缺依赖/没权限，也可能是它在用错的方法硬试。",
            "evidence": " ／ ".join(samples),
            "advice": "先看报错原文：环境问题补环境，比让它反复重试快得多。",
        })

    reads = sum(1 for o in ops if o["type"] == "tool_call" and o.get("tool") in READ_TOOLS)
    writes = sum(1 for o in ops if o["type"] == "tool_call" and o.get("tool") in WRITE_TOOLS)
    shells = sum(1 for o in ops if o["type"] == "tool_call" and o.get("tool") in SHELL_TOOLS)
    admin = sum(1 for o in ops if o["type"] == "tool_call" and o.get("tool") in ADMIN_TOOLS)
    # 管理型节点（派活/预算/验收）本来就不产出代码，不该提示"只看不写"
    # 同理，审核/调研岗读了不写是本职，只有"执行岗只读不写"才值得预警
    is_manager = admin > 0 and writes == 0 and admin >= reads
    # bash 常被用来生成/改写文件，有 shell 动作说明没在干等
    if reads >= 8 and writes == 0 and shells == 0 and not is_manager and is_executor:
        issues.append({
            "kind": "stuck", "severity": "medium",
            "title": f"读了 {reads} 次，一次都没动手写",
            "detail": "长时间只看不产出，可能在反复确认，也可能找不到切入点。",
            "evidence": f"read={reads}, write={writes}",
            "advice": "给它更具体的落点（指定文件、指定结构），比让它自己找快。",
        })
    return issues


# --- 组装 -------------------------------------------------------------------

def _brief(text: str, n: int = 90) -> str:
    """压成一行短句。"""
    s = re.sub(r"\s+", " ", str(text or "")).strip()
    return s[:n] + ("…" if len(s) > n else "")


# 内部工具名 → 人话。用户不该看到 list_colleagues 这种函数名。
TOOL_LABELS: Dict[str, str] = {
    "list_colleagues": "查有谁在岗",
    "set_project_budget": "定预算",
    "set_project_name": "给项目起名",
    "notify_ceo": "向老板汇报",
    "report_to_ceo": "向老板汇报",
    "dispatch_child": "派活",
    "accept_child": "接收下游交付",
    "reject_child": "打回下游交付",
    "cancel_child": "取消下游任务",
    "create_product": "建产品",
    "create_issue": "登记待办",
    "resolve_issue": "关掉待办",
    "update_issue": "改待办",
    "search_market": "逛人才市场",
    "hire_employee": "招人",
    "fire_employee": "辞退",
    "read_node_detail": "查任务详情",
    "write_report": "写报告",
    "read_report": "看报告",
    "list_projects": "看项目列表",
    "get_project_status": "查项目进度",
    "ask_ceo": "向老板请示",
    "request_clarification": "请人补说明",
    "approve": "批准",
    "reject": "驳回",
    "submit_for_review": "提交待审",
    "update_task_status": "更新任务状态",
    "add_memory": "记笔记",
    "search_memory": "翻笔记",
    "web_search": "上网查",
    "fetch_url": "读网页",
}

# 这些前缀的工具统一归到"探索代码"
_EXPLORE_PREFIX = ("grep", "search", "glob", "find", "ls", "list")


def _tool_label(tool: str) -> str:
    """把工具名翻成人话；不认识就原样返回（总比空着强）。"""
    t = (tool or "").strip()
    if not t:
        return "动作"
    if t in TOOL_LABELS:
        return TOOL_LABELS[t]
    low = t.lower()
    if low.startswith(_EXPLORE_PREFIX):
        return "找文件"
    return t


def stream_events(project_dir: str | Path, node_id: str,
                  limit: int = 60) -> List[Dict[str, Any]]:
    """把原始工具事件翻译成人话，用于「正在干什么」的实时流。

    原始日志是 read({...}) / write({...}) 的机器格式，人要读懂还得自己翻译。
    这里只做一件事：说清楚"它读了哪个文件 / 改了哪个文件 / 跑了什么命令"。
    """
    ops = collect_events(project_dir, node_id)
    out: List[Dict[str, Any]] = []

    for o in ops:
        if o.get("type") != "tool_call":
            continue
        tool = o.get("tool") or ""
        path = o.get("path") or ""
        name = Path(path).name if path else ""
        args = o.get("args") or {}

        # 有些工具的"参数"看着像路径其实不是（read_node_detail 的 node_id、
        # dispatch_child 的 title），显示成"看 xxx"会让人以为它在读文件。
        NO_PATH_READ = {"read_node_detail", "search_memory", "search_market"}

        if tool in WRITE_TOOLS:
            verb = "改文件" if tool.startswith("edit") else "写文件"
            out.append({"kind": "write", "icon": "✏️",
                        "text": f"{verb} {name or path}", "detail": path})
        elif tool in NO_PATH_READ:
            out.append({"kind": "read", "icon": "👀",
                        "text": _tool_label(tool), "detail": ""})
        elif tool in READ_TOOLS:
            out.append({"kind": "read", "icon": "👀",
                        "text": f"看 {name or path or _tool_label(tool)}", "detail": path})
        elif tool in SHELL_TOOLS:
            cmd = ""
            if isinstance(args, dict):
                cmd = str(args.get("command") or args.get("cmd") or args.get("script") or "")
            out.append({"kind": "shell", "icon": "⌨️",
                        "text": f"跑命令 {_brief(cmd, 70)}" if cmd else "跑命令",
                        "detail": _brief(cmd, 300)})
        elif tool in ADMIN_TOOLS:
            title = ""
            if isinstance(args, dict):
                title = str(args.get("title") or args.get("name") or args.get("reason") or "")
            label = _tool_label(tool)
            out.append({"kind": "admin", "icon": "📮",
                        "text": f"{label} {_brief(title, 50)}" if title else label,
                        "detail": ""})
        else:
            out.append({"kind": "other", "icon": "·", "text": _tool_label(tool), "detail": ""})

    return out[-limit:]


def _pick_artifact(project_dir: Path) -> tuple:
    """挑一个能代表产物的文件用于核对。"""
    if not project_dir.is_dir():
        return "", ""
    for pat in ("**/index.html", "**/*.html", "**/README.md", "**/*.md"):
        for f in project_dir.glob(pat):
            if "nodes" in f.parts or f.name.startswith("debug_trace"):
                continue
            try:
                return f.name, f.read_text(encoding="utf-8", errors="replace")
            except Exception:
                continue
    return "", ""


def analyze_node(project_dir: str | Path, node_id: str, requirement: str = "") -> Dict[str, Any]:
    """分析单个节点的执行过程，返回方向/遗漏/空转问题。"""
    pdir = Path(project_dir)
    ops = collect_events(pdir, node_id)

    if not ops:
        return {"node_id": node_id, "has_process": False, "issues": [],
                "counts": {"writes": 0, "reads": 0, "high": 0, "medium": 0},
                "artifact": "", "steps": 0}

    art_name, art_text = _pick_artifact(pdir)

    issues: List[Dict[str, Any]] = []
    writes_list = [o for o in ops if o["type"] == "tool_call"
                   and o.get("tool") in WRITE_TOOLS and o.get("path")]
    issues += _check_direction(requirement, ops, pdir)
    issues += _check_gaps(requirement, art_text, writes_list)
    issues += _check_stuck(ops, requirement)

    rank = {"high": 0, "medium": 1, "low": 2}
    issues.sort(key=lambda x: rank.get(x.get("severity", "low"), 3))
    # 把节点信息挂到每条信号上，前端才能定位到具体是谁、哪个任务
    for i in issues:
        i.setdefault("node_id", node_id)

    writes = sum(1 for o in ops if o["type"] == "tool_call"
                 and o.get("tool") in WRITE_TOOLS and o.get("path"))
    reads = sum(1 for o in ops if o["type"] == "tool_call" and o.get("tool") in READ_TOOLS)

    return {
        "node_id": node_id,
        "has_process": True,
        "steps": len([o for o in ops if o["type"] == "tool_call"]),
        "counts": {
            "writes": writes,
            "reads": reads,
            "high": sum(1 for i in issues if i["severity"] == "high"),
            "medium": sum(1 for i in issues if i["severity"] == "medium"),
        },
        "artifact": art_name,
        "issues": issues,
    }