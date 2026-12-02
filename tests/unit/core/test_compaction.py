"""上下文压缩。

三条主线，每条都对应一个会**把请求打挂**或**把内容弄丢**的失败模式：

1. 切点边界 —— 切在 tool 往返中间，请求直接 400；
2. 投影结构 —— 系统提示被压掉，模型忘记自己是谁；
3. 降级 —— 摘要失败时如果抛出去，一整轮任务跟着死。

另外还锁住一个容易被改坏的行为：压缩**不改图状态**，只是给这一轮换个视图。
"""

from __future__ import annotations

import pytest
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage

from onemancompany.core.compaction import CompactionConfig, reset_cache
from onemancompany.core.compaction.boundary import (
    find_balanced_cut,
    is_safe_cut,
    split_for_projection,
)
from onemancompany.core.compaction.contract import (
    content_text,
    estimate_messages_tokens,
    estimate_tokens,
    message_tokens,
)
from onemancompany.core.compaction.engine import (
    build_pre_model_hook,
    compact_if_needed,
    has_checkpoint,
)
from onemancompany.core.compaction.summarize import frame_summary, looks_like_checkpoint


@pytest.fixture(autouse=True)
def _clean_cache():
    reset_cache()
    yield
    reset_cache()


class RecordingModel:
    """假模型：记录被调用次数，返回一段固定摘要。"""

    def __init__(self, text: str = "## Primary Request and Intent\n- 做事", fail: bool = False):
        self.calls = 0
        self.text = text
        self.fail = fail

    async def ainvoke(self, messages):
        self.calls += 1
        if self.fail:
            raise RuntimeError("provider down")
        return AIMessage(self.text)


def _tool_roundtrip(i: int, size: int = 3000) -> list:
    return [
        AIMessage(f"call {i}", tool_calls=[{"name": "bash", "args": {"c": i}, "id": f"t{i}"}]),
        ToolMessage("r" * size, tool_call_id=f"t{i}"),
        AIMessage(f"done {i}"),
    ]


def _long_history(rounds: int = 40, size: int = 3000) -> list:
    messages = [SystemMessage("SYSTEM PROMPT")]
    for i in range(rounds):
        messages.extend(_tool_roundtrip(i, size))
    return messages


SMALL = CompactionConfig(
    context_window=20_000, threshold_ratio=0.8, headroom_tokens=2_000, retain_tokens=3_000
)


# ---------------------------------------------------------------------------
# 度量
# ---------------------------------------------------------------------------


class TestEstimation:
    def test_cjk_costs_more_than_latin(self):
        assert estimate_tokens("中" * 1000) > estimate_tokens("a" * 1000)

    def test_empty_is_zero(self):
        assert estimate_tokens("") == 0
        assert estimate_messages_tokens([]) == 0

    def test_tool_call_args_are_counted(self):
        """参数是模型生成的，不算进去就会低估压力。"""
        plain = AIMessage("hi")
        with_call = AIMessage(
            "", tool_calls=[{"name": "bash", "args": {"command": "x" * 2000}, "id": "1"}]
        )
        assert message_tokens(with_call) > message_tokens(plain)

    def test_content_blocks_are_flattened(self):
        assert content_text([{"type": "text", "text": "ab"}, "cd"]) == "abcd"

    def test_image_block_has_cost(self):
        assert "image" in content_text([{"type": "image_url", "image_url": "x"}])


class TestConfig:
    def test_threshold_is_the_conservative_of_both_rules(self):
        config = CompactionConfig(context_window=100_000, threshold_ratio=0.8, headroom_tokens=16_384)
        assert config.threshold == 80_000

    def test_headroom_can_win(self):
        config = CompactionConfig(context_window=100_000, threshold_ratio=0.95, headroom_tokens=50_000)
        assert config.threshold == 50_000

    def test_retain_never_exceeds_threshold(self):
        config = CompactionConfig(context_window=100_000, threshold_ratio=0.5, retain_tokens=99_999)
        assert config.retain_budget < config.threshold

    def test_pathological_window_is_rejected(self):
        """窗口比余量还小时阈值会塌成 1，压缩永远触发不了 —— 这该在装配时就被拒。"""
        config = CompactionConfig(context_window=10_000, threshold_ratio=0.5, headroom_tokens=16_384)
        with pytest.raises(ValueError, match="阈值"):
            config.validate()

    def test_retain_must_be_below_threshold(self):
        # 窗口正常，只有 retain 超了 —— 要走到这一条检查而不是阈值检查
        config = CompactionConfig(context_window=100_000, threshold_ratio=0.5, retain_tokens=60_000)
        with pytest.raises(ValueError, match="retain_tokens"):
            config.validate()


# ---------------------------------------------------------------------------
# 切点边界 —— 切错就直接 400
# ---------------------------------------------------------------------------


class TestBoundary:
    def test_cut_before_tool_message_is_unsafe(self):
        messages = [
            SystemMessage("s"),
            AIMessage("", tool_calls=[{"name": "b", "args": {}, "id": "1"}]),
            ToolMessage("r", tool_call_id="1"),
            AIMessage("done"),
        ]
        assert not is_safe_cut(messages, 2)

    def test_cut_after_complete_roundtrip_is_safe(self):
        messages = [
            SystemMessage("s"),
            AIMessage("", tool_calls=[{"name": "b", "args": {}, "id": "1"}]),
            ToolMessage("r", tool_call_id="1"),
            AIMessage("done"),
        ]
        assert is_safe_cut(messages, 3)

    def test_parallel_tool_results_not_split(self):
        messages = [
            SystemMessage("s"),
            AIMessage(
                "",
                tool_calls=[
                    {"name": "a", "args": {}, "id": "1"},
                    {"name": "b", "args": {}, "id": "2"},
                ],
            ),
            ToolMessage("r1", tool_call_id="1"),
            ToolMessage("r2", tool_call_id="2"),
            AIMessage("final"),
        ]
        assert not is_safe_cut(messages, 3)
        assert is_safe_cut(messages, 4)

    def test_edges_are_never_safe(self):
        messages = [SystemMessage("s"), HumanMessage("h")]
        assert not is_safe_cut(messages, 0)
        assert not is_safe_cut(messages, len(messages))

    def test_balanced_cut_keeps_system_out(self):
        messages = [SystemMessage("s")] + [HumanMessage("x" * 500) for _ in range(50)]
        cut = find_balanced_cut(messages, 2000, message_tokens)
        assert cut > 0

    def test_balanced_cut_zero_when_everything_fits(self):
        messages = [SystemMessage("s"), HumanMessage("hi")]
        assert find_balanced_cut(messages, 100_000, message_tokens) == 0

    def test_split_is_complementary(self):
        messages = [HumanMessage(str(i)) for i in range(6)]
        head, tail = split_for_projection(messages, 2)
        assert head + tail == messages


# ---------------------------------------------------------------------------
# 投影
# ---------------------------------------------------------------------------


class TestProjection:
    async def test_short_history_untouched(self):
        model = RecordingModel()
        messages = [SystemMessage("s"), HumanMessage("hi")]
        projected, result = await compact_if_needed(messages, model, SMALL)
        assert result is None
        assert projected is messages
        assert model.calls == 0

    async def test_long_history_gets_compacted(self):
        model = RecordingModel()
        messages = _long_history()
        projected, result = await compact_if_needed(messages, model, SMALL)
        assert result is not None
        assert len(projected) < len(messages)
        assert result.released_tokens > 0
        assert model.calls == 1

    async def test_system_message_stays_first(self):
        model = RecordingModel()
        projected, _ = await compact_if_needed(_long_history(), model, SMALL)
        assert type(projected[0]).__name__ == "SystemMessage"
        assert projected[0].content == "SYSTEM PROMPT"

    async def test_checkpoint_is_framed(self):
        model = RecordingModel()
        projected, _ = await compact_if_needed(_long_history(), model, SMALL)
        assert has_checkpoint(projected)

    async def test_retained_prefix_is_not_a_loose_tool_message(self):
        """这条要是挂了，线上就是 400 —— 保留区不能以孤立 ToolMessage 开头。"""
        model = RecordingModel()
        projected, _ = await compact_if_needed(_long_history(), model, SMALL)
        body = projected[2:]  # 跳过 system 与摘要
        assert type(body[0]).__name__ != "ToolMessage"

    async def test_mid_history_system_messages_are_dropped(self):
        """同 thread 反复 run 会追加一堆 SystemMessage，投影时只留最前面那批。"""
        model = RecordingModel()
        messages = _long_history()
        messages.insert(20, SystemMessage("重复的系统提示"))
        projected, _ = await compact_if_needed(messages, model, SMALL)
        systems = [m for m in projected if type(m).__name__ == "SystemMessage"]
        assert len(systems) == 1

    async def test_original_messages_are_not_mutated(self):
        model = RecordingModel()
        messages = _long_history()
        snapshot = list(messages)
        await compact_if_needed(messages, model, SMALL)
        assert messages == snapshot


# ---------------------------------------------------------------------------
# 降级与缓存
# ---------------------------------------------------------------------------


class TestDegradation:
    async def test_summary_failure_falls_back_to_full_history(self):
        model = RecordingModel(fail=True)
        messages = _long_history()
        projected, result = await compact_if_needed(messages, model, SMALL)
        assert result is None
        assert projected is messages

    async def test_disabled_config_does_nothing(self):
        model = RecordingModel()
        config = CompactionConfig(enabled=False, context_window=1000, retain_tokens=100)
        projected, result = await compact_if_needed(_long_history(), model, config)
        assert result is None
        assert model.calls == 0

    async def test_unsplittable_history_is_left_alone(self):
        """整段是一个不可分单元时宁可不压，也不要发一个必然被拒的请求。"""
        model = RecordingModel()
        messages = [
            SystemMessage("s"),
            AIMessage("", tool_calls=[{"name": "b", "args": {"x": "y" * 200_000}, "id": "1"}]),
            ToolMessage("r", tool_call_id="1"),
        ]
        _, result = await compact_if_needed(messages, model, SMALL)
        assert result is None


class TestCache:
    async def test_second_call_reuses_summary(self):
        model = RecordingModel()
        messages = _long_history()
        _, first = await compact_if_needed(messages, model, SMALL, node_id="n1")
        _, second = await compact_if_needed(messages, model, SMALL, node_id="n1")
        assert first is not None and second is not None
        assert second.from_cache
        assert model.calls == 1

    async def test_different_nodes_do_not_share(self):
        model = RecordingModel()
        messages = _long_history()
        await compact_if_needed(messages, model, SMALL, node_id="a")
        await compact_if_needed(messages, model, SMALL, node_id="b")
        assert model.calls == 2


# ---------------------------------------------------------------------------
# hook 接线
# ---------------------------------------------------------------------------


class TestHook:
    async def test_hook_returns_none_when_not_needed(self):
        hook = build_pre_model_hook(RecordingModel(), SMALL, node_id="h1")
        assert await hook({"messages": [SystemMessage("s"), HumanMessage("hi")]}) is None

    async def test_hook_returns_projection(self):
        hook = build_pre_model_hook(RecordingModel(), SMALL, node_id="h2")
        out = await hook({"messages": _long_history()})
        assert out is not None and "llm_input_messages" in out

    async def test_hook_survives_empty_state(self):
        hook = build_pre_model_hook(RecordingModel(), SMALL, node_id="h3")
        assert await hook({}) is None

    async def test_result_callback_fires(self):
        seen = []
        hook = build_pre_model_hook(
            RecordingModel(), SMALL, node_id="h4", on_result=seen.append
        )
        await hook({"messages": _long_history()})
        assert seen and seen[0].covered_upto > 0

    async def test_broken_callback_does_not_break_projection(self):
        def boom(_):
            raise RuntimeError("callback bug")

        hook = build_pre_model_hook(RecordingModel(), SMALL, node_id="h5", on_result=boom)
        out = await hook({"messages": _long_history()})
        assert out is not None


class TestSummaryText:
    def test_framing_round_trips(self):
        framed = frame_summary("内容")
        assert looks_like_checkpoint(framed)

    def test_plain_text_is_not_a_checkpoint(self):
        assert not looks_like_checkpoint("普通消息")
