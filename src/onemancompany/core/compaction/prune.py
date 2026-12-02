"""工具结果剪枝：压缩前先做一次确定性的瘦身，能省掉一整次摘要调用。

对应 DSH 的 ``dsh-compaction-tool-result-pruner``：超过阈值（默认 8192 字符）
的工具结果换成「头 4096 + 标记 + 尾 1024」。它**不调用模型**，所以：

- 剪完压力已经降到阈值以下 → 完全不用发摘要请求（省一次最贵的调用）；
- 剪完还不够 → 摘要模型读到的输入也更小，不会自己先撞窗口。

和 ``core/tool_limits.py`` 的分工：那边在工具**产出时**截断并把全文落盘
（spill），面向"这一轮"；这里面向历史里已经存在的 ToolMessage——老数据、
绕过 spill 的调用，或者压缩阈值比 spill 更小的情况。两边都用"首尾保留"，
因为结论常在结尾（报错、汇总、exit status）。
"""

from __future__ import annotations

from loguru import logger

# 被剪掉的中段用什么标记。措辞与 DSH 一致，便于对照排查。
PRUNE_MARKER = "\n\n[... tool result middle pruned ...]\n\n"

DEFAULT_THRESHOLD_CHARS = 8_192
DEFAULT_HEAD_CHARS = 4_096
DEFAULT_TAIL_CHARS = 1_024

# 头 + 尾 + 标记必须小于阈值，否则"剪完反而更长"。
MIN_THRESHOLD_MARGIN = 32


def content_text(content: object) -> str:
    """把消息 content 转成纯文本（str 或 block 列表）。"""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for block in content:
            if isinstance(block, str):
                parts.append(block)
            elif isinstance(block, dict):
                if block.get("type") == "text":
                    parts.append(str(block.get("text", "")))
                elif block.get("type") in ("image_url", "image"):
                    parts.append("[image]")
            else:
                parts.append(str(block))
        return "".join(parts)
    return str(content or "")


def is_prunable(message: object) -> bool:
    return type(message).__name__ == "ToolMessage"


def prune_text(text: str, *, threshold_chars: int, head_chars: int, tail_chars: int) -> str | None:
    """按字符预算剪掉中段；没超预算返回 None（表示不用改）。"""
    if len(text) <= threshold_chars:
        return None
    head = text[:head_chars]
    tail = text[-tail_chars:] if tail_chars > 0 else ""
    return head + PRUNE_MARKER + tail


def _replace_content(message, text: str):
    """复制一条消息并替换 content，绝不改原对象（历史要能原样回放）。"""
    if hasattr(message, "model_copy"):
        try:
            return message.model_copy(update={"content": text})
        except Exception:  # pragma: no cover - 非 pydantic 实现兜底
            pass
    try:
        return type(message)(content=text, tool_call_id=getattr(message, "tool_call_id", ""),
                             name=getattr(message, "name", None))
    except Exception:  # pragma: no cover
        return message


def prune_tool_results(
    messages: list,
    *,
    threshold_chars: int = DEFAULT_THRESHOLD_CHARS,
    head_chars: int = DEFAULT_HEAD_CHARS,
    tail_chars: int = DEFAULT_TAIL_CHARS,
) -> tuple[list, int]:
    """返回 (剪枝后的新列表, 被剪条数)。没有需要剪的就原样返回同一个列表。"""
    if threshold_chars <= 0 or head_chars + tail_chars + MIN_THRESHOLD_MARGIN > threshold_chars:
        return messages, 0

    out: list = []
    pruned = 0
    for message in messages:
        if not is_prunable(message):
            out.append(message)
            continue
        text = content_text(getattr(message, "content", ""))
        new_text = prune_text(
            text,
            threshold_chars=threshold_chars,
            head_chars=head_chars,
            tail_chars=tail_chars,
        )
        if new_text is None:
            out.append(message)
            continue
        out.append(_replace_content(message, new_text))
        pruned += 1

    if pruned:
        logger.debug("[compaction] 剪枝 {} 条超大工具结果（阈值 {} 字符）", pruned, threshold_chars)
    return (out, pruned) if pruned else (messages, 0)
