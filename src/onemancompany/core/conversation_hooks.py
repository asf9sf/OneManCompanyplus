"""Close hooks registry for conversation lifecycle.

Each conversation type can register a close hook via @register_close_hook.
ConversationService.close() calls run_close_hook() to dispatch.
"""

from __future__ import annotations

import asyncio
from datetime import datetime
from typing import Awaitable, Callable

from loguru import logger

from onemancompany.core.conversation import Conversation, resolve_conv_dir, load_messages
from onemancompany.core.models import ConversationType, EventType

_close_hooks: dict[str, Callable[..., Awaitable[dict | None]]] = {}


def register_close_hook(conv_type: str):
    """Decorator to register a close hook for a conversation type."""
    def decorator(fn):
        _close_hooks[conv_type] = fn
        logger.debug("[conversation] registered close hook: {}", conv_type)
        return fn
    return decorator


def _reset_hooks() -> None:
    """Clear all registered hooks. Only for testing."""
    _close_hooks.clear()


async def run_close_hook(conv: Conversation, wait: bool = False) -> dict | None:
    """Run the close hook for a conversation type."""
    hook = _close_hooks.get(conv.type)
    if not hook:
        logger.debug("[conversation] no close hook for type={}", conv.type)
        return None

    logger.debug("[conversation] running close hook: type={}, wait={}", conv.type, wait)
    if wait:
        return await hook(conv)
    else:
        asyncio.create_task(_run_hook_safe(hook, conv))
        return None


async def _run_hook_safe(hook, conv: Conversation) -> None:
    """Wrapper for fire-and-forget hooks — logs exceptions instead of swallowing."""
    try:
        await hook(conv)
    except Exception:
        logger.exception("[conversation] async close hook failed for {}", conv.id)


# ---------------------------------------------------------------------------
# Built-in close hooks
# ---------------------------------------------------------------------------


@register_close_hook(ConversationType.ONE_ON_ONE)
async def _close_oneonone(conv: Conversation) -> dict | None:
    """Close hook for 1-on-1 conversations.

    Generates employee reflection on the meeting, updates work principles
    if CEO gave actionable guidance, and saves 1-on-1 summary to guidance notes.
    """
    from langchain_core.messages import HumanMessage, SystemMessage

    from onemancompany.agents.base import make_llm
    from onemancompany.core.llm_utils import llm_invoke_with_retry
    from onemancompany.core import store as _store
    from onemancompany.core.events import event_bus, CompanyEvent
    from onemancompany.core.store import load_employee as _load_emp

    employee_id = conv.employee_id
    logger.info("[conversation] oneonone close hook: conv={}, employee={}", conv.id, employee_id)

    emp_data = _load_emp(employee_id)
    if not emp_data:
        logger.error("[conversation] oneonone close: employee {} not found", employee_id)
        return {"reflection": "", "principles_updated": False, "note_saved": False}

    emp_name = emp_data.get("name", "")
    emp_nickname = emp_data.get("nickname", "")
    emp_role = emp_data.get("role", "")
    emp_dept = emp_data.get("department", "")

    # Load conversation messages from disk
    conv_dir = resolve_conv_dir(conv)
    messages = load_messages(conv_dir)

    if not messages:
        logger.debug("[conversation] oneonone close: no messages, skipping reflection")
        await _store.save_employee_runtime(employee_id, is_listening=False)
        return {"reflection": "", "principles_updated": False, "note_saved": False}

    # Build transcript from conversation messages
    transcript_lines = []
    for msg in messages:
        speaker = "CEO" if msg.role == "ceo" else emp_name
        transcript_lines.append(f"{speaker}: {msg.text}")
    transcript = "\n".join(transcript_lines)

    current_principles = emp_data.get("work_principles", "") or "（暂无工作准则）"

    # [中文] 这段 prompt 产出的 SUMMARY 会作为「一对一记录」直接展示在界面上，
    # 所以正文要求中文。注意 UPDATED:/NO_UPDATE/SUMMARY: 三个标记是代码解析用的，
    # 必须保持原样，不能翻译。
    _DEPT_ZH = {
        "HR": "人力", "Operations": "运营", "Engineering": "工程",
        "Design": "设计", "Sales": "销售", "Executive": "管理层",
        "CEO Office": "CEO 办公室", "Marketing": "市场",
    }
    dept_zh = _DEPT_ZH.get(emp_dept, emp_dept or "")
    reflection_prompt = (
        f"你是 {emp_name}（{emp_nickname}，{emp_role}，部门：{dept_zh}）。\n\n"
        f"你刚和 CEO 进行了一次一对一面谈。以下是对话记录：\n\n"
        f"{transcript}\n\n"
        f"你当前的工作准则：\n{current_principles}\n\n"
        f"请完成两件事：\n\n"
        f"1. 工作准则：CEO 是否传达了任何可执行的指导、指令或期望，"
        f"应当纳入你的工作准则？\n"
        f"   如果是——输出 UPDATED: 后接完整的更新后工作准则（Markdown 格式）。\n"
        f"   如果否——输出 NO_UPDATE\n\n"
        f"2. 面谈记录：写一段简洁的一对一面谈记录（2-4 句话），总结本次对话的关键"
        f"讨论点、决定和待办事项。包含日期。格式：SUMMARY: 后接记录正文。\n\n"
        f"**所有正文内容必须使用简体中文**（技术名词如 API、JSON 保持原文；"
        f"UPDATED / NO_UPDATE / SUMMARY 这三个标记保持英文原样）。\n\n"
        f"输出格式（两段都必填）：\n"
        f"UPDATED: ... 或 NO_UPDATE\n"
        f"SUMMARY: ..."
    )

    principles_updated = False
    note_saved = False

    try:
        llm = make_llm(employee_id)
        result = await llm_invoke_with_retry(llm, [
            SystemMessage(content="你是公司员工，正在回顾一次与 CEO 的面谈。所有输出必须使用简体中文（UPDATED / NO_UPDATE / SUMMARY 标记保持英文原样）。"),
            HumanMessage(content=reflection_prompt),
        ], category="oneonone", employee_id=employee_id)
        response_text = result.content.strip()
    except Exception as e:
        logger.error("[conversation] oneonone reflection failed for {}: {}", employee_id, e)
        await _store.save_employee_runtime(employee_id, is_listening=False)
        await event_bus.publish(CompanyEvent(
            type=EventType.GUIDANCE_END,
            payload={"employee_id": employee_id, "name": emp_name,
                     "principles_updated": False, "note_saved": False},
            agent="CEO",
        ))
        return {"reflection": "", "principles_updated": False, "note_saved": False}

    # Parse principles update — require markers on own line to reduce false positives
    # Prepend newline so markers at start of response also match
    _resp = "\n" + response_text
    if "\nUPDATED:" in _resp and "\nNO_UPDATE" not in _resp.split("\nSUMMARY:")[0]:
        updated_start = _resp.index("\nUPDATED:") + len("\nUPDATED:")
        summary_start = _resp.find("\nSUMMARY:")
        if summary_start > updated_start:
            new_principles = _resp[updated_start:summary_start].strip()
        else:
            new_principles = _resp[updated_start:].strip()
        if new_principles:
            await _store.save_work_principles(employee_id, new_principles)
            principles_updated = True
            logger.info("[conversation] oneonone: updated work principles for {}", employee_id)

    # Parse and save 1-1 summary as guidance note
    if "\nSUMMARY:" in _resp:
        summary_start = _resp.index("\nSUMMARY:") + len("\nSUMMARY:")
        summary_text = _resp[summary_start:].strip()
        if summary_text:
            date_str = datetime.now().strftime("%Y-%m-%d")
            note = f"**{date_str} 1-1 Meeting**\n{summary_text}"
            existing_notes = _store.load_employee_guidance(employee_id)
            existing_notes.append(note)
            await _store.save_guidance(employee_id, existing_notes)
            note_saved = True
            logger.info("[conversation] oneonone: saved guidance note for {}", employee_id)

    # End the meeting
    await _store.save_employee_runtime(employee_id, is_listening=False)
    await event_bus.publish(CompanyEvent(
        type=EventType.GUIDANCE_END,
        payload={
            "employee_id": employee_id,
            "name": emp_name,
            "principles_updated": principles_updated,
            "note_saved": note_saved,
        },
        agent="CEO",
    ))

    logger.info("[conversation] oneonone close complete: employee={}, principles_updated={}, note_saved={}",
                employee_id, principles_updated, note_saved)
    return {"reflection": response_text, "principles_updated": principles_updated, "note_saved": note_saved}
