"""压缩管线的两处升级：先剪枝、再压，压不到就多压一轮（对齐 DSH）。

锁住的行为：
1. 剪枝不调模型，且一条消息都不丢；只剪 ToolMessage 的中段。
2. 剪枝没解决问题时才发摘要请求（省一次最贵的调用）。
3. 一轮压不到阈值以下会再来一轮（``max_passes``）。
4. 摘要缓存必须校验指纹——否则不同 thread 会把别人的摘要塞进来。
"""

from __future__ import annotations

import pytest
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage

from onemancompany.core.compaction import CompactionConfig, reset_cache
from onemancompany.core.compaction.engine import compact_if_needed
from onemancompany.core.compaction.prune import (
    PRUNE_MARKER,
    prune_text,
    prune_tool_results,
)


@pytest.fixture(autouse=True)
def _clean_cache():
    reset_cache()
    yield
    reset_cache()


class RecordingModel:
    def __init__(self, text: str = "## Primary Request and Intent\n- 做事"):
        self.calls = 0
        self.text = text

    async def ainvoke(self, messages):
        self.calls += 1
        return AIMessage(self.text)


def _tool_history(size: int = 7_000, rounds: int = 25) -> list:
    messages = [SystemMessage("SYSTEM")]
    for i in range(rounds):
        messages.append(
            AIMessage(f"call {i}", tool_calls=[{"name": "bash", "args": {"i": i}, "id": f"t{i}"}])
        )
        messages.append(ToolMessage("X" * size, tool_call_id=f"t{i}"))
        messages.append(AIMessage(f"done {i}"))
    return messages


def _big_tool_history(size: int = 60_000, rounds: int = 1) -> list:
    """单条超大工具结果：剪枝就能解决，不需要摘要。"""
    return _tool_history(size=size, rounds=rounds)


PRUNE_SMALL = CompactionConfig(
    context_window=20_000,
    threshold_ratio=0.8,
    headroom_tokens=2_000,
    retain_tokens=3_000,
    prune_threshold_chars=8_192,
    prune_head_chars=4_096,
    prune_tail_chars=1_024,
)


class TestPruneText:
    def test_short_text_untouched(self):
        assert prune_text("x" * 100, threshold_chars=8_192, head_chars=4_096, tail_chars=1_024) is None

    def test_keeps_head_and_tail(self):
        text = "HEAD" + "m" * 20_000 + "TAIL"
        out = prune_text(text, threshold_chars=8_192, head_chars=4_096, tail_chars=1_024)
        assert out is not None
        assert out.startswith("HEAD")
        assert out.endswith("TAIL")
        assert PRUNE_MARKER in out
        assert len(out) < len(text)

    def test_budget_is_respected(self):
        out = prune_text("x" * 100_000, threshold_chars=8_192, head_chars=4_096, tail_chars=1_024)
        assert len(out) <= 8_192


class TestPruneMessages:
    def test_only_tool_messages_are_touched(self):
        ai = AIMessage("A" * 20_000)
        human = HumanMessage("H" * 20_000)
        tool = ToolMessage("T" * 20_000, tool_call_id="1")
        out, pruned = prune_tool_results([ai, human, tool])
        assert pruned == 1
        assert out[0] is ai and out[1] is human
        assert out[2] is not tool
        assert len(out[2].content) < 20_000

    def test_original_not_mutated(self):
        tool = ToolMessage("T" * 20_000, tool_call_id="1")
        before = tool.content
        prune_tool_results([tool])
        assert tool.content == before

    def test_no_change_returns_same_list(self):
        tool = ToolMessage("small", tool_call_id="1")
        messages = [tool]
        out, pruned = prune_tool_results(messages)
        assert pruned == 0
        assert out is messages


class TestEngineWithPrune:
    async def test_prune_alone_avoids_llm_call(self):
        """只有一个超大工具结果时，剪枝就够了——不该花一次摘要调用。"""
        model = RecordingModel()
        messages = _big_tool_history(size=60_000, rounds=1)
        projected, result = await compact_if_needed(messages, model, PRUNE_SMALL)

        assert model.calls == 0
        assert result is not None
        assert result.extra.get("mode") == "prune_only"
        assert result.extra.get("pruned") == 1
        # 消息条数不变（没摘要、没丢历史），只是内容变短
        assert len(projected) == len(messages)

    async def test_still_over_threshold_falls_through_to_summary(self):
        """很多「剪不动」的中等结果（< 8K 字符）→ 剪枝没用，必须摘要。"""
        model = RecordingModel()
        messages = _tool_history(size=7_000, rounds=25)
        projected, result = await compact_if_needed(messages, model, PRUNE_SMALL)
        assert result is not None
        assert result.extra.get("mode") == "summarized"
        assert model.calls >= 1
        assert len(projected) < len(messages)


class TestMultiPass:
    async def test_retries_when_still_over_threshold(self):
        """保留区里有一条压不掉的巨大消息时，要再压一轮才算收敛。"""
        model = RecordingModel()
        messages = [SystemMessage("S")]
        for i in range(60):
            messages.append(HumanMessage(f"turn {i} " + "a" * 200))
            messages.append(AIMessage(f"ans {i} " + "b" * 200))
        messages.append(AIMessage("giant " + "g" * 300_000))

        config = CompactionConfig(
            context_window=20_000,
            threshold_ratio=0.8,
            headroom_tokens=2_000,
            retain_tokens=3_000,
            max_passes=2,
            prune_enabled=False,
        )
        projected, result = await compact_if_needed(messages, model, config)

        assert result is not None
        assert result.extra["passes"] == 2
        assert model.calls == 2
        assert len(projected) < len(messages)

    async def test_single_pass_when_enough(self):
        model = RecordingModel()
        messages = _tool_history(size=7_000, rounds=25)
        _, result = await compact_if_needed(messages, model, PRUNE_SMALL)
        assert result is not None
        assert result.extra["passes"] == 1
        assert model.calls == 1


class TestCacheFingerprint:
    async def test_same_node_different_history_does_not_reuse(self):
        """同一 node 的两段不同历史，绝不能共用缓存摘要。"""
        model = RecordingModel()
        a = [SystemMessage("S")] + [
            m for i in range(100) for m in (HumanMessage(f"A{i} " + "a" * 300), AIMessage(f"ra{i} " + "c" * 300))
        ]
        b = [SystemMessage("S")] + [
            m for i in range(100) for m in (HumanMessage(f"B{i} " + "b" * 300), AIMessage(f"rb{i} " + "d" * 300))
        ]
        config = CompactionConfig(
            context_window=20_000, threshold_ratio=0.8, headroom_tokens=2_000,
            retain_tokens=3_000, prune_enabled=False,
        )
        _, first = await compact_if_needed(a, model, config, node_id="same")
        _, second = await compact_if_needed(b, model, config, node_id="same")
        assert first is not None and second is not None
        assert second.from_cache is False
        assert model.calls == 2

    async def test_identical_history_reuses(self):
        model = RecordingModel()
        messages = _tool_history(size=7_000, rounds=25)
        _, first = await compact_if_needed(messages, model, PRUNE_SMALL, node_id="n1")
        _, second = await compact_if_needed(messages, model, PRUNE_SMALL, node_id="n1")
        assert first is not None and second is not None
        assert second.from_cache is True
        assert model.calls == 1

    async def test_growing_history_merges_incrementally(self):
        """对话变长、切点后移时，只摘要新增那段并并进旧检查点，不重读全史。"""
        model = RecordingModel()
        messages = _tool_history(size=7_000, rounds=25)
        _, first = await compact_if_needed(messages, model, PRUNE_SMALL, node_id="n2")
        assert first is not None

        grown = list(messages) + [
            HumanMessage("继续聊 " + "z" * 2_000),
            AIMessage("收到 " + "y" * 2_000),
        ]
        _, second = await compact_if_needed(grown, model, PRUNE_SMALL, node_id="n2")

        assert second is not None
        assert second.extra.get("merged_from"), "切点后移时应走增量合并"
        assert model.calls == 2, "只该为增量多花一次摘要调用"
