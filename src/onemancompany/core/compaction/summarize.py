"""把一段对话压成检查点摘要。

模板直接取自 DeepSeek Harness 的 ``dsh-compaction-basic``（MIT）。它值钱的地方
不在措辞，而在**固定的八段结构**：只要结构不变，摘要就能当作稳定前缀被后续
请求复用，模型也不会因为每次摘要格式不同而重新摸索。

两条规则是从它们的实现里抄来的，都很关键：

1. 空段落写 ``(none)``，不许删段 —— 删段会让下一次摘要的上下文缺一块。
2. 已有 ``<compacted-summary>`` 时，它是上一份检查点，**保留仍为真的事实、
   丢掉过期的、合并成单一摘要**，不要逐字复制。否则反复压缩会把同一段内容
   层层堆叠，摘要最终比原文还长。
"""

from __future__ import annotations

from loguru import logger

COMPACTION_INSTRUCTION = """You are now acting as a compaction engine for this AI agent. Condense the conversation ABOVE into a structured checkpoint that lets another model resume the work with no loss of essential context.

Output EXACTLY the Markdown structure below: keep every section, in order. Use terse bullets, not prose paragraphs. Write "(none)" for an empty section — never drop a section.

## Primary Request and Intent
- [the user's original and evolving goals; quote verbatim where the exact wording matters]

## Key Technical Concepts
- [technologies, frameworks, patterns, and conventions in play]

## Files and Code
- [exact path: why it matters, key changes or snippets]

## Errors and Fixes
- [error: how it was resolved, plus any related user feedback]

## Pending Jobs
- [explicitly requested work not yet completed]

## Current Work
- [precisely what was in progress at this checkpoint]

## Next Step
- [the single next action, directly in line with the most recent request, or "(none)"]

## Critical Context
- [decisions and their rationale, constraints, user preferences, open questions, data needed to continue]

Rules:
- Write in the same language the conversation uses. Preserve exact file paths, commands, error strings, identifiers, numeric values, function signatures, and syntax fragments verbatim.
- Capture user feedback and explicit instructions faithfully, especially corrections.
- Do NOT mention this summarization request or that the context was compacted.
- Output only the checkpoint text: do not call any tool or take any other action.
- If the conversation already contains a <compacted-summary> block, it is a PRIOR checkpoint. Do not copy it forward verbatim: preserve still-true facts, drop stale ones, and merge newer information into a single consolidated summary under the same structure.
"""

SUMMARY_OPEN = "<compacted-summary>"
SUMMARY_CLOSE = "</compacted-summary>"


def render_plain_transcript(messages: list) -> str:
    """把消息渲染成可摘要的纯文本。

    不走 LangChain 的 message 对象——摘要请求是一次普通补全，不该携带
    tool schema，否则模型可能反过来发一个 tool_call，而我们没法执行它。
    """
    from onemancompany.core.compaction.contract import content_text

    lines: list[str] = []
    for message in messages:
        role = type(message).__name__.replace("Message", "").lower() or "unknown"
        text = content_text(getattr(message, "content", "")).strip()
        if text:
            lines.append(f"[{role}] {text}")
        for call in getattr(message, "tool_calls", None) or []:
            if isinstance(call, dict):
                name = call.get("name", "?")
                args = str(call.get("args", ""))[:400]
                lines.append(f"[{role}->tool] {name}({args})")
    return "\n\n".join(lines)


def frame_summary(summary: str) -> str:
    """给摘要套上标签，方便后续识别这是检查点而不是普通用户输入。"""
    return f"{SUMMARY_OPEN}\n{summary.strip()}\n{SUMMARY_CLOSE}"


def looks_like_checkpoint(text: str) -> bool:
    return SUMMARY_OPEN in text and SUMMARY_CLOSE in text


async def summarize_messages(
    model,
    messages: list,
    *,
    max_chars: int = 8000,
) -> str | None:
    """调用模型生成摘要。失败返回 None，由调用方决定是降级还是放弃压缩。

    失败必须降级而不是抛——压缩是优化，不能因为摘要挂了就把整轮任务带崩。
    """
    from langchain_core.messages import HumanMessage, SystemMessage

    transcript = render_plain_transcript(messages)
    if not transcript.strip():
        return None

    try:
        response = await model.ainvoke(
            [
                SystemMessage(content=COMPACTION_INSTRUCTION),
                HumanMessage(content=f"Conversation to condense:\n\n{transcript}"),
            ]
        )
    except Exception as exc:  # 摘要失败不该影响主流程
        logger.warning("[compaction] 摘要请求失败: {}", exc)
        return None

    text = getattr(response, "content", "")
    if isinstance(text, list):
        text = "".join(
            str(b.get("text", "")) if isinstance(b, dict) else str(b) for b in text
        )
    text = (text or "").strip()
    if not text:
        return None

    if len(text) > max_chars:
        logger.debug("[compaction] 摘要超长 {}，截到 {}", len(text), max_chars)
        text = text[:max_chars]

    return text
