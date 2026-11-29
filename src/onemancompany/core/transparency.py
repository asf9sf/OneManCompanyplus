"""任务过程透明化：把员工埋在长文本里的"卡点 / 决策 / 建议"提取成结构化信号。

设计原则
--------
员工的汇报本身是详细的（常常几千字），问题不在数据缺失，而在信息过载：
用户点开只看到一堵墙，看不出"卡在哪、要我定什么、我该调什么"。

本模块只做**只读提取**，不改变任何任务状态，也不额外调用 LLM：
- 元信息（状态/标题/重试次数/挂起原因）来自 task_tree.yaml
- 长文本（description / result）来自 nodes/<id>.yaml
用规则捞出三类可执行信号，并保留原文便于回看。
"""

from __future__ import annotations

import re
from typing import Any, Dict, List

# --- 信号词表 ---------------------------------------------------------------

BLOCKER_PAT = re.compile(
    r"(拦截|超时|失败|报错|异常|阻塞|卡住|卡在|无法|不能|没能|未通过|被驳回|"
    r"冲突|缺少|缺失|不存在|拒绝|error|failed|timeout)",
    re.I,
)

# 决策点必须是真的在"问人"，而不是提到"待定/二选一"这类规则的陈述句。
# 例如 "review_report 只认 PASS/FAIL 二选一" 是验收规则，不是请 CEO 决策。
DECISION_PAT = re.compile(
    r"(待您|请您|请 ?CEO|请老板|需要您|等您|等待您|请示|"
    r"请裁决|请拍板|请指示|请确认|待确认|等 CEO)",
)

ACTION_PAT = re.compile(
    r"(建议|推荐|应当|应该|需要排查|需排查|可以改成|改为|考虑|优化|"
    r"另开单|补一个|加个|调整|阈值)",
)

_MAX_SENT = 200

# 任务要求句式（"必须…/禁止…/不能只是…"）：这是下发的指令，不是实际发生的故障。
# 若不过滤，几乎每一条需求都会被当成"卡点"，把真正的错误淹没掉。
_REQUIREMENT_PAT = re.compile(
    r"(必须|禁止|务必|严禁|不得|不能只是|需要确保|按要求|依照要求|"
    r"若执行|若出现|如遇|如果遇到|不要|切勿|绝不能|降级为)",   # 条件式/禁令式指令
)

# Markdown / 表格残渣清理
_MD_NOISE = re.compile(r"[#*`>|]+|^\s*\|.*\|\s*$|^-{2,}")

# 系统内部状态编码（形如 awaiting_children,no_watchdog=1）：对人类无意义，不算卡点
_INTERNAL_CODE = re.compile(r"^[a-z_]+(=[\w%]+)?(,[a-z_]+(=[\w%]+)?)*$")


# 角色/职责的模板描述（"给 CEO 的汇报、请示、确认"）不是真的在请示谁
_TEMPLATE_PAT = re.compile(r"^(给|向).{0,12}(汇报|请示|确认|报告)(、|，|,|和|及)")
_EN_PROMPT_PAT = re.compile(
    r"(\byour\b|\byou\b|^If\b|^Use\b|^Review\b|^Make sure\b|^Do not\b|^Ensure\b)",
    re.I,
)


def _is_requirement(sent: str) -> bool:
    """判断这句话是"下发的要求"还是"已发生的事实"。

    要求句讲的是将来该怎么做（必须/禁止/若…就…），对"卡在哪"没有信息量；
    事实句讲的是已经发生了什么（报错/超时/失败），才是用户要看的。
    """
    if _REQUIREMENT_PAT.search(sent):
        return True
    if _TEMPLATE_PAT.search(sent):
        return True
    # 纯英文句子多半是注入的 prompt，不是员工中文汇报
    if not re.search(r"[\u4e00-\u9fff]", sent) and _EN_PROMPT_PAT.search(sent):
        return True
    return False


def _is_internal_code(s: str) -> bool:
    """判断是否为状态机内部编码而非人类可读文本。"""
    s = s.strip()
    if not s or " " in s or len(s) < 4:
        return False
    if not re.search(r"[a-z]", s):
        return False
    # 中文/大写开头的正常句子不算
    return bool(_INTERNAL_CODE.match(s))


def _clean(line: str) -> str:
    """去掉 Markdown 标记、表格分隔行，保留可读文字。"""
    line = line.strip()
    if not line:
        return ""
    # 纯表格分隔行（---|---）直接丢弃
    if re.fullmatch(r"[\s|:\-]+", line):
        return ""
    # 表格数据行也丢弃：以 | 开头或 | 分隔超过 2 段
    if line.startswith("|") or line.count("|") >= 2:
        return ""
    line = re.sub(r"^\s*[-*•·]\s+|^\s*\d+[.、)]\s+", "", line)   # 列表符
    line = re.sub(r"^#{1,6}\s*", "", line)                        # 标题
    line = line.replace("**", "").replace("__", "")
    line = line.replace("`", "")
    line = re.sub(r"^\[([^\]]*)\]\s*", r"\1 ", line)              # [EA 自动回复] xxx
    return line.strip()


def _split_sentences(text: str) -> List[str]:
    """按行 + 句末标点切句，过滤掉无实质内容的碎片。"""
    if not text:
        return []
    parts: List[str] = []
    for raw in str(text).replace("\r", "\n").split("\n"):
        line = _clean(raw)
        if not line:
            continue
        # 过滤系统内部状态串，如 awaiting_children,no_watchdog=1
        if re.fullmatch(r"[a-z_]+(=[\w%]+)?(,[a-z_]+(=[\w%]+)?)*", line):
            continue
        for seg in re.split(r"(?<=[。！？；!?;])", line):
            seg = seg.strip().rstrip("。；;：")
            if len(seg) < 8:
                continue
            # 段内也可能夹带系统状态串，剔除后再判
            if re.fullmatch(r"[a-z_]+(=[\w%]+)?(,[a-z_]+(=[\w%]+)?)*", seg):
                continue
            parts.append(seg)
    return parts


def _clip(s: str) -> str:
    s = re.sub(r"\s+", " ", s).strip()
    return s if len(s) <= _MAX_SENT else s[:_MAX_SENT] + "…"


def _node_title(node: Dict[str, Any]) -> str:
    """节点标题：优先用真标题，否则退到描述首句，但要去掉英文系统样板前缀。

    很多节点没有 title，description_preview 是 "[Child Task Failure] The following
    child tasks have failed" 这类英文回填文字，直接展示对用户毫无意义。
    """
    t = str(node.get("title") or "").strip()
    if not t:
        t = str(node.get("description_preview") or "").strip()
    if not t:
        return str(node.get("id") or "")
    t = re.sub(r"^\[[^\]]*\]\s*", "", t)                      # 去掉 [Child Task Failure]
    # 形如 "The following child tasks have been cancelled: [00104] 【Sprint…】"
    # 前半截是系统英文样板，真正可读的内容在中文/方括号之后
    m = re.search(r"[\u4e00-\u9fff【]", t)
    if m and not re.search(r"[\u4e00-\u9fff]", t[:m.start()]):
        t = t[m.start():]
    # 仍是纯英文样板 → 不可读，退回「未命名任务」
    if not re.search(r"[\u4e00-\u9fff]", t):
        return "未命名任务"
    return _clip(t)[:60]


def _dedup_key(sent: str) -> str:
    """同一句话可能同时命中"建议"和"待决策"，用统一指纹做跨类去重。"""
    return re.sub(r"[^\u4e00-\u9fffA-Za-z0-9]", "", sent)[:60]


def _collect(text: str, pat: re.Pattern, kind: str, seen: set,
             out: List[Dict[str, Any]], source: str, node: Dict[str, Any],
             limit: int = 10, shared: set | None = None) -> None:
    if not text or len(out) >= limit:
        return
    for sent in _split_sentences(text):
        if len(out) >= limit:
            return
        if not pat.search(sent):
            continue
        # 排除否定式误判："不建议 / 无需 / 不含待定 / 没有失败"
        if re.search(r"不(建议|推荐|需要|含|存在|会|再)|无需|并非|没有(发现)?(失败|报错)", sent):
            continue
        # 命令语气 = 下发的指令而非已发生的事，对用户没有信息量
        if _is_requirement(sent):
            continue
        key = _dedup_key(sent)
        if key in seen:
            continue
        if shared is not None:
            if key in shared:
                continue
            shared.add(key)
        seen.add(key)
        out.append({
            "kind": kind,
            "text": _clip(sent),
            "source": source,
            "node_id": node.get("id", ""),
            "node_title": _node_title(node),
            "employee_id": node.get("employee_id", ""),
            "status": node.get("status", ""),
        })


def extract_signals(tree_nodes: List[Dict[str, Any]],
                    node_texts: Dict[str, Dict[str, Any]]) -> Dict[str, Any]:
    """提取三类信号。tree_nodes 来自 task_tree，node_texts 是 id -> {description,result}。"""
    blockers: List[Dict[str, Any]] = []
    decisions: List[Dict[str, Any]] = []
    actions: List[Dict[str, Any]] = []
    sb, sd, sa = set(), set(), set()
    # 跨类去重：一句话只归一类，优先按"卡点 > 待决策 > 建议"的顺序认领
    shared = set()

    for n in tree_nodes:
        nid = str(n.get("id") or "")
        txt = node_texts.get(nid) or {}
        desc = str(txt.get("description") or "")
        res = str(txt.get("result") or "")
        # 先看结构化的 hold_reason（最可信的卡点），但跳过内部状态编码
        hold = str(n.get("hold_reason") or "").strip()
        if hold and not _is_internal_code(hold):
            key = hold[:50]
            if key not in sb:
                sb.add(key)
                blockers.append({
                    "kind": "blocker",
                    "text": _clip(hold),
                    "source": "挂起原因",
                    "node_id": nid,
                    "node_title": n.get("title") or n.get("description_preview", "")[:40],
                    "employee_id": n.get("employee_id", ""),
                    "status": n.get("status", ""),
                })
        # 卡点/决策/建议只从「员工汇报」里捞。任务描述是 CEO 下的指令，
        # 天然全是"必须/禁止/不能"，从中提取会把每条需求都误报成故障。
        _collect(res, BLOCKER_PAT, "blocker", sb, blockers, "汇报", n, shared=shared)
        _collect(res, DECISION_PAT, "decision", sd, decisions, "汇报", n, shared=shared)
        _collect(res, ACTION_PAT, "action", sa, actions, "汇报", n, shared=shared)

        # 例外：任务确实卡住时，描述里往往写明了卡在哪，此时才补充取用
        if desc and str(n.get("status") or "") in ("failed", "blocked", "holding"):
            _collect(desc, BLOCKER_PAT, "blocker", sb, blockers, "任务", n, limit=3, shared=shared)

    return {
        "blockers": blockers,
        "decisions": decisions,
        "actions": actions,
        "counts": {
            "blocker": len(blockers),
            "decision": len(decisions),
            "action": len(actions),
        },
    }


def node_summary(node: Dict[str, Any], text: Dict[str, Any] | None = None) -> Dict[str, Any]:
    """每个节点一句话摘要：状态 + 结论 + 是否有卡点 + 重试情况。"""
    text = text or {}
    res = str(text.get("result") or "")
    desc = str(text.get("description") or node.get("description_preview") or "")

    first = ""
    for s in _split_sentences(res):
        # 跳过纯标题式碎片，优先取有实义的句子
        if len(s) >= 12 and not s.endswith("："):
            first = s
            break
    if not first:
        for s in _split_sentences(desc):
            if len(s) >= 12:
                first = s
                break

    return {
        "node_id": str(node.get("id") or ""),
        "title": _node_title(node),
        "status": str(node.get("status") or ""),
        "node_type": str(node.get("node_type") or ""),
        "employee_id": str(node.get("employee_id") or ""),
        "summary": _clip(first) if first else "（员工没有留下文字结论）",
        "has_blocker": bool(BLOCKER_PAT.search(res or "")),
        "retry_count": int(node.get("retry_count") or 0),
        "stall_retry_count": int(node.get("stall_retry_count") or 0),
        # 内部状态编码（awaiting_children,no_watchdog=1）对人类无意义，不当作挂起原因展示
        "hold_reason": (
            _clip(str(node.get("hold_reason") or ""))
            if node.get("hold_reason") and not _is_internal_code(str(node.get("hold_reason")))
            else ""
        ),
        "cost_usd": float(node.get("cost_usd") or 0),
        "result_len": len(res),
        "parent_id": str(node.get("parent_id") or ""),
        "children_ids": list(node.get("children_ids") or []),
        "created_at": str(node.get("created_at") or ""),
        "completed_at": str(node.get("completed_at") or ""),
    }


def build_report(tree: Dict[str, Any], node_texts: Dict[str, Dict[str, Any]]) -> Dict[str, Any]:
    """组装完整的过程透视报告。"""
    nodes = list((tree.get("nodes") or {}).values()) if isinstance(tree.get("nodes"), dict) \
        else list(tree.get("nodes") or [])

    summaries = [node_summary(n, node_texts.get(str(n.get("id")))) for n in nodes]
    signals = extract_signals(nodes, node_texts)

    total_cost = sum(float(n.get("cost_usd") or 0) for n in nodes)
    retried = [s for s in summaries if s["retry_count"] or s["stall_retry_count"]]
    held = [s for s in summaries if s["hold_reason"]]

    return {
        "project_id": tree.get("project_id", ""),
        "root_id": tree.get("root_id", ""),
        "node_count": len(nodes),
        "total_cost_usd": round(total_cost, 4),
        "retried_nodes": retried,
        "held_nodes": held,
        "nodes": summaries,
        "signals": signals,
    }