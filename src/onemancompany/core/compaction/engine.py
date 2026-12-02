"""压缩引擎：在每次模型调用前投影出一个更短的历史。

落点是 LangGraph 的 ``pre_model_hook``——它在每次 LLM 调用前运行，返回
``{"llm_input_messages": [...]}`` 只替换**这一次**的输入，不改图状态里的
``messages``。于是：

- 图状态（以及 checkpointer 里的存档）始终是完整历史，可以回放；
- 模型看到的是「系统提示 + 摘要 + 近期原文」；
- 压缩崩了、摘要挂了，历史毫发无损，下一轮还能重来。

这正是 DSH 说的「日志不改，只加表面投影」（``surfaceOp: replace``），只不过
他们投影的是 SessionEvent 日志，我们投影的是 LangGraph 的 state。
"""

from __future__ import annotations

import hashlib

from loguru import logger

from onemancompany.core.compaction.boundary import find_balanced_cut, split_for_projection
from onemancompany.core.compaction.contract import (
    CompactionConfig,
    CompactionResult,
    content_text,
    estimate_messages_tokens,
    message_tokens,
)
from onemancompany.core.compaction.prune import prune_tool_results
from onemancompany.core.compaction.summarize import (
    frame_summary,
    looks_like_checkpoint,
    summarize_messages,
)

# 进程内摘要缓存：key=(project_dir, node_id) → (covered_upto, summary)
# 这是性能优化，不是真相来源；丢了最多重算一次摘要。
_SUMMARY_CACHE: dict[tuple[str, str], tuple[int, str]] = {}

# 上限，防止长跑的进程无限攒
_MAX_CACHE_ENTRIES = 256


def reset_cache() -> None:
    _SUMMARY_CACHE.clear()


def _cache_key(project_dir: str, node_id: str) -> tuple[str, str]:
    return (str(project_dir or ""), str(node_id or ""))


def _history_fingerprint(messages: list) -> str:
    """取历史前段的指纹，用来确认摘要缓存还对应同一批内容。

    只取被摘要覆盖的那一段——后面新追加的消息不该让缓存失效。
    """
    h = hashlib.sha1()
    for message in messages:
        h.update(type(message).__name__.encode())
        content = getattr(message, "content", "")
        h.update(str(content)[:512].encode("utf-8", errors="replace"))
    return h.hexdigest()


def _system_prefix(messages: list) -> list:
    """开头连续的 SystemMessage。它们不进压缩区，原样留在最前。"""
    end = 0
    while end < len(messages) and type(messages[end]).__name__ == "SystemMessage":
        end += 1
    return messages[:end]


def _dedupe_leading_systems(messages: list) -> list:
    """去掉中段重复的 SystemMessage。

    每次 ``run()`` 都会往同一 thread 追加一个新的 SystemMessage，跑几轮之后
    历史里就散着一堆几乎一样的系统提示。它们是纯冗余，且部分 provider 不接受
    对话中途出现的 system 角色。投影时只保留最前的那一段。
    """
    leading = _system_prefix(messages)
    tail = [
        m for m in messages[len(leading):] if type(m).__name__ != "SystemMessage"
    ]
    return leading + tail


async def compact_if_needed(
    messages: list,
    model,
    config: CompactionConfig,
    *,
    project_dir: str = "",
    node_id: str = "",
    employee_id: str = "",
) -> tuple[list, CompactionResult | None]:
    """按需压缩。返回 (投影后的消息, 结果或 None)。

    分三步，和 DSH 的压缩管线一一对应：

    1. **先剪枝**（不调模型）：超大工具结果只留首尾。剪完就低于阈值的话，
       一条消息都不丢，也完全不发摘要请求——这是最省钱的一档。
    2. **再摘要**：从尾部往前留够 ``retain_budget``，前面整段压成检查点。
    3. **压不到阈值以下就再来一轮**（最多 ``max_passes`` 轮，预算减半）：
       DSH 的 ``compactionRetries``；兜住"单条消息特别大"这类一轮压不动的情况。

    没有压缩时原样返回 ``messages``，调用方可以据此判断"这一轮什么都没动"。
    """
    if not config.enabled or len(messages) < 4:
        return messages, None

    before = estimate_messages_tokens(messages)
    if before <= config.threshold:
        return messages, None

    # ── 1. 确定性剪枝 ────────────────────────────────────────────
    working = messages
    pruned = 0
    if config.prune_enabled:
        working, pruned = prune_tool_results(
            messages,
            threshold_chars=config.prune_threshold_chars,
            head_chars=config.prune_head_chars,
            tail_chars=config.prune_tail_chars,
        )

    used = estimate_messages_tokens(working)
    if used <= config.threshold:
        result = CompactionResult(
            compacted_messages=0,
            retained_messages=len(working),
            released_tokens=max(before - used, 0),
            summary_chars=0,
            covered_upto=0,
            extra={
                "before_tokens": before,
                "passes": 0,
                "pruned": pruned,
                "mode": "prune_only",
            },
        )
        logger.info(
            "[compaction] {} 只剪枝不摘要：{} 条工具结果，释放约 {} tokens",
            node_id or employee_id or "agent", pruned, result.released_tokens,
        )
        return working, result

    # ── 2/3. 摘要 + 多轮收敛 ────────────────────────────────────
    key = _cache_key(project_dir, node_id)
    budget = config.retain_budget
    passes = 0
    first_cut = 0
    from_cache = False
    max_passes = max(1, config.max_passes)

    while passes < max_passes:
        cut = find_balanced_cut(working, budget, message_tokens)
        if cut <= 0:
            if passes == 0:
                # 没有安全切点：整段对话是一个不可分割的单元（比如全在同一个
                # tool 往返里）。宁可不压，也不要发一个会被 400 拒掉的请求。
                logger.debug("[compaction] 无安全切点，跳过这一轮（{} tokens）", used)
            break

        fingerprint = _history_fingerprint(working[:cut])
        summary: str | None = None
        merged_from = 0
        region_chars = 0

        cached = _SUMMARY_CACHE.get(key)
        if cached:
            cached_cut, cached_fp, cached_summary = cached
            # 命中条件：缓存覆盖的段没变（指纹一致），且不比这次需要的更靠后。
            # 只比 cut 大小、不比指纹是错的——不同 thread 共用同一个
            # (project_dir, node_id) 时会把别的会话的摘要塞进来。
            if (
                cached_summary
                and cached_cut <= cut
                and _history_fingerprint(working[:cached_cut]) == cached_fp
            ):
                if cached_cut == cut:
                    # 切点没动：直接复用，一次模型调用都不花
                    summary = cached_summary
                    fingerprint = cached_fp
                    from_cache = True
                else:
                    # 切点往后移了（对话又长了）：只摘要**新增的那一段**，
                    # 让模型把它并进旧检查点。这样跨轮压缩的成本只和增量有关，
                    # 不会每轮把整段历史重新读一遍（那就是 O(n²) 烧 token）。
                    tail = working[cached_cut:cut]
                    region_chars = sum(
                        len(content_text(getattr(m, "content", ""))) for m in tail
                    )
                    from langchain_core.messages import HumanMessage

                    summary = await summarize_messages(
                        model,
                        [HumanMessage(content=frame_summary(cached_summary)), *tail],
                        max_chars=config.max_summary_chars,
                    )
                    merged_from = cached_cut

        if summary is None:
            compacted, _ = split_for_projection(working, cut)
            region_chars = sum(
                len(content_text(getattr(m, "content", ""))) for m in compacted
            )
            # 已经压过的区域别再喂给摘要模型一次——它本身就是一份检查点，
            # 模板里已经交代了「保留仍为真的事实、合并成单一摘要」。
            summary = await summarize_messages(
                model, compacted, max_chars=config.max_summary_chars
            )
            if not summary:
                logger.warning("[compaction] 摘要为空，保留原始历史（{} tokens）", used)
                break
            if region_chars > 0 and len(summary) >= region_chars:
                # 摘要没比被压掉的原文短 → 压了反而更大，放弃这一轮
                logger.warning(
                    "[compaction] 摘要 {} 字符 >= 被压区域 {} 字符，放弃压缩",
                    len(summary), region_chars,
                )
                break
            if len(_SUMMARY_CACHE) >= _MAX_CACHE_ENTRIES:
                _SUMMARY_CACHE.clear()
            _SUMMARY_CACHE[key] = (cut, fingerprint, summary)
        elif merged_from:
            # 增量合并出来的新检查点要更新缓存，否则下一轮还会从旧切点重算
            if len(_SUMMARY_CACHE) >= _MAX_CACHE_ENTRIES:
                _SUMMARY_CACHE.clear()
            _SUMMARY_CACHE[key] = (cut, fingerprint, summary)

        working = _project(working, cut, summary)
        passes += 1
        if passes == 1:
            first_cut = cut

        if estimate_messages_tokens(working) <= config.threshold:
            break
        # 还超阈值：收紧保留预算再压一轮（DSH 的额外一次尝试）
        budget = max(budget // 2, 1_000)
        logger.info(
            "[compaction] 第 {} 轮后仍超阈值，收紧保留预算到 {} 再压一轮",
            passes, budget,
        )

    if passes == 0:
        return messages, None

    projected = working
    result = CompactionResult(
        compacted_messages=first_cut,
        retained_messages=len(projected),
        released_tokens=max(before - estimate_messages_tokens(projected), 0),
        summary_chars=len(summary or ""),
        covered_upto=first_cut,
        from_cache=from_cache,
        extra={
            "before_tokens": before,
            "passes": passes,
            "pruned": pruned,
            "mode": "summarized",
            "merged_from": merged_from,
            "fingerprint": fingerprint if passes else "",
        },
    )

    logger.info(
        "[compaction] {} 压 {} 轮，首轮切点 {}，释放约 {} tokens（剩 {} 条，剪枝 {} 条）",
        node_id or employee_id or "agent",
        passes,
        first_cut,
        result.released_tokens,
        len(projected),
        pruned,
    )
    return projected, result


def _project(messages: list, cut: int, summary: str) -> list:
    """组装投影：系统前缀 + 摘要 + 近期原文。"""
    from langchain_core.messages import HumanMessage

    leading = _system_prefix(messages)
    retained = _dedupe_leading_systems(messages[cut:])

    summary_message = HumanMessage(content=frame_summary(summary))
    return [*leading, summary_message, *retained]


def build_pre_model_hook(
    model,
    config: CompactionConfig,
    *,
    project_dir: str = "",
    node_id: str = "",
    employee_id: str = "",
    on_result=None,
):
    """构造 LangGraph 的 ``pre_model_hook``。

    ``on_result`` 可选回调，用来把压缩结果写进 events.jsonl 做审计。
    """

    async def hook(state: dict) -> dict | None:
        messages = state.get("messages") or []
        try:
            projected, result = await compact_if_needed(
                messages,
                model,
                config,
                project_dir=project_dir,
                node_id=node_id,
                employee_id=employee_id,
            )
        except Exception as exc:  # 压缩是优化，绝不能把主流程带崩
            logger.warning("[compaction] 投影失败，用原始历史: {}", exc)
            return None

        if result is None:
            return None

        if on_result is not None:
            try:
                on_result(result)
            except Exception as exc:  # 记录失败同样不该影响主流程
                logger.debug("[compaction] 结果回调失败: {}", exc)

        return {"llm_input_messages": projected}

    return hook


def has_checkpoint(messages: list) -> bool:
    """历史里是否已经有压缩检查点（用于诊断与测试）。"""
    return any(
        looks_like_checkpoint(str(getattr(m, "content", ""))) for m in messages
    )
