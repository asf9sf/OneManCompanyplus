"""切点边界：不能把一次工具调用和它的结果劈到投影两边。

这是压缩里唯一会**直接把请求打挂**的地方。LangGraph / 各家 API 都要求
``assistant(tool_calls=[...])`` 后面紧跟着对应的 ``tool`` 消息；一旦投影后
保留区以一条孤立的 ``ToolMessage`` 开头，或者压缩区留下一个没有结果的
``tool_calls``，请求会以 400 拒绝，而且报错信息通常很难看懂。

DSH 用 ``toolPairingBalancedBefore`` / ``toolPairingBalancedAfter`` 两个
helper 守住这件事。这里换算成等价判定：
**切点 ``i`` 安全 ⇔ ``messages[i]`` 不是 ToolMessage**。
理由：ToolMessage 永远紧跟在发起它的 AIMessage 后面，所以只要切点不落在
ToolMessage 上，前面那批 tool_calls 就已经全部闭合了。
"""

from __future__ import annotations


def _is_tool_message(message: object) -> bool:
    # 用类名判断，避免把 langchain_core 硬编码进依赖图；这里只关心形状。
    return type(message).__name__ == "ToolMessage"


def _has_tool_calls(message: object) -> bool:
    return bool(getattr(message, "tool_calls", None))


def is_safe_cut(messages: list, index: int) -> bool:
    """在 ``index`` 处切分是否安全。

    ``messages[:index]`` 被压缩，``messages[index:]`` 逐字保留。
    """
    if index <= 0 or index >= len(messages):
        return False
    # 保留区以孤立 ToolMessage 开头 → 它的调用方在压缩区里，非法
    if _is_tool_message(messages[index]):
        return False
    # 压缩区以「还在等结果」的 tool_calls 结尾 → 同样非法
    if _has_tool_calls(messages[index - 1]) and not _is_tool_message(messages[index]):
        return False
    return True


def find_safe_cut_at_or_before(messages: list, index: int) -> int:
    """从 ``index`` 往前找最近的合法切点。找不到返回 0（表示不压）。"""
    for i in range(min(index, len(messages) - 1), 0, -1):
        if is_safe_cut(messages, i):
            return i
    return 0


def find_balanced_cut(
    messages: list,
    retain_budget: int,
    token_fn,
    *,
    keep_system: bool = True,
) -> int:
    """从尾部往前累计，找到「保留区刚好够 ``retain_budget``」的合法切点。

    ``token_fn`` 是单条消息的 token 估算函数（注入进来便于测试）。
    ``keep_system`` 为真时，开头连续的 SystemMessage 永远不进压缩范围——
    系统提示词是这次运行的骨架，压掉它摘要里也没法还原。
    """
    floor = 0
    if keep_system:
        while floor < len(messages) and type(messages[floor]).__name__ == "SystemMessage":
            floor += 1

    budget = retain_budget
    cut = len(messages)
    for i in range(len(messages) - 1, floor - 1, -1):
        cost = token_fn(messages[i])
        if budget - cost < 0 and cut < len(messages):
            break
        budget -= cost
        cut = i

    if cut >= len(messages):
        # 全都在预算内，不需要压
        return 0

    cut = find_safe_cut_at_or_before(messages, cut)

    # 切点退到 floor 之前就等于什么都没压
    return cut if cut > floor else 0


def split_for_projection(messages: list, cut: int) -> tuple[list, list]:
    """按切点分成 (被压缩区, 保留区)。"""
    return messages[:cut], messages[cut:]
