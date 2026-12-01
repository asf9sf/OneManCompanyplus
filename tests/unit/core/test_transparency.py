"""过程透明化：从员工的长汇报里捞出"卡在哪 / 要我定什么 / 该调什么"。

这里的判断全是规则匹配，误报会直接变成用户眼前的噪音（一篇正常汇报被标出
十条"卡点"），所以每条规则都配一条"不该报"的用例。
"""

from __future__ import annotations

import pytest

from onemancompany.core import transparency as t


# ---------------------------------------------------------------------------
# 句式判定
# ---------------------------------------------------------------------------


class TestIsRequirement:
    @pytest.mark.parametrize("sent", [
        "必须在交付前跑一遍测试",
        "禁止把逻辑拆到多个文件",
        "若执行失败则重试三次",
        "如果遇到超时就跳过",
        "不要新建测试脚本",
        "给 CEO 的汇报、请示、确认",
        "Your task is to review the code",
        "Make sure the file exists",
    ])
    def test_requirement(self, sent):
        assert t._is_requirement(sent) is True

    @pytest.mark.parametrize("sent", [
        "测试跑完后发现两个用例失败，已修复",
        "写入 index.html 时报错：权限不足",
        "交付物已完成，共 477 行",
    ])
    def test_fact(self, sent):
        assert t._is_requirement(sent) is False


class TestIsInternalCode:
    @pytest.mark.parametrize("code", [
        "awaiting_children",
        "awaiting_children,no_watchdog=1",
        "processing",
        "stalled=2",
    ])
    def test_internal(self, code):
        assert t._is_internal_code(code) is True

    @pytest.mark.parametrize("text", [
        "",
        "失败",
        "ab",          # 太短
        "normal words",  # 有空格
        "12345",       # 没字母
        "等待下游交付",  # 中文
    ])
    def test_not_internal(self, text):
        assert t._is_internal_code(text) is False


# ---------------------------------------------------------------------------
# 文本清理
# ---------------------------------------------------------------------------


class TestClean:
    @pytest.mark.parametrize("raw", ["", "   "])
    def test_empty(self, raw):
        assert t._clean(raw) == ""

    def test_table_separator_dropped(self):
        assert t._clean("|---|---|") == ""
        assert t._clean(" --- | :-- ") == ""

    def test_table_row_dropped(self):
        assert t._clean("| 名称 | 状态 |") == ""

    def test_list_and_heading_markers(self):
        assert t._clean("- 完成了登录页") == "完成了登录页"
        assert t._clean("1. 写了样式") == "写了样式"
        assert t._clean("## 交付清单") == "交付清单"

    def test_markup_stripped(self):
        assert t._clean("**加粗**了 `代码`") == "加粗了 代码"

    def test_auto_reply_bracket(self):
        assert t._clean("[EA 自动回复] 已收到") == "EA 自动回复 已收到"


class TestSplitSentences:
    def test_splits_on_sentence_end(self):
        out = t._split_sentences("第一句话写得比较长一些。第二句话也够长可以留下！")
        # 只有句末的"。"被剥掉，"！"保留
        assert out == ["第一句话写得比较长一些", "第二句话也够长可以留下！"]

    def test_drops_short_fragments(self):
        """短于 8 字的碎片单独成行没有信息量，直接丢。"""
        assert t._split_sentences("短。这一句足够长可以保留。") == ["这一句足够长可以保留"]

    def test_drops_internal_code_lines(self):
        assert t._split_sentences("awaiting_children,no_watchdog=1") == []

    def test_drops_embedded_internal_code(self):
        assert t._split_sentences("状态是 stalled=2 这里有空格所以不算") == [
            "状态是 stalled=2 这里有空格所以不算"]

    def test_empty(self):
        assert t._split_sentences("") == []

    def test_handles_crlf(self):
        out = t._split_sentences("第一行内容足够长了\r\n第二行内容也足够长")
        assert len(out) == 2


class TestClip:
    def test_short_untouched(self):
        assert t._clip("abc") == "abc"

    def test_long_truncated(self):
        out = t._clip("x" * 300)
        assert out.endswith("…") and len(out) == t._MAX_SENT + 1

    def test_whitespace_collapsed(self):
        assert t._clip("a\n  b") == "a b"


class TestNodeTitle:
    def test_prefers_title(self):
        assert t._node_title({"title": "做番茄钟"}) == "做番茄钟"

    def test_falls_back_to_preview(self):
        assert t._node_title({"description_preview": "写一个计时器"}) == "写一个计时器"

    def test_no_text_returns_id(self):
        assert t._node_title({"id": "abc"}) == "abc"

    def test_strips_bracket_prefix(self):
        assert t._node_title({"title": "[Child Task Failure] 番茄钟超时"}) == "番茄钟超时"

    def test_english_boilerplate_dropped(self):
        """系统英文样板 + 中文尾巴，只留可读部分。"""
        got = t._node_title({
            "title": "The following child tasks have failed: 【做图标】交付失败"})
        assert got == "【做图标】交付失败"

    def test_pure_english_becomes_placeholder(self):
        assert t._node_title({"title": "The following child tasks failed"}) == "未命名任务"

    def test_truncated_to_60(self):
        assert len(t._node_title({"title": "长" * 100})) <= 61


class TestDedupKey:
    def test_ignores_punctuation(self):
        assert t._dedup_key("失败，重试！") == t._dedup_key("失败重试")

    def test_keeps_chinese_and_alnum(self):
        assert t._dedup_key("abc123中文") == "abc123中文"


# ---------------------------------------------------------------------------
# 信号提取
# ---------------------------------------------------------------------------


def _node(nid="n1", status="completed", **kw):
    return {"id": nid, "status": status, "employee_id": "00001",
            "title": f"任务{nid}", **kw}


class TestExtractSignals:
    def test_blocker_from_hold_reason(self):
        r = t.extract_signals([_node(status="holding", hold_reason="等待下游交付")], {})
        assert [b["text"] for b in r["blockers"]] == ["等待下游交付"]
        assert r["blockers"][0]["source"] == "挂起原因"

    def test_internal_code_hold_reason_skipped(self):
        """awaiting_children 这类内部编码对人类没意义。"""
        r = t.extract_signals([_node(status="holding", hold_reason="awaiting_children")], {})
        assert r["blockers"] == []

    def test_blocker_from_result(self):
        r = t.extract_signals([_node()], {"n1": {"result": "写入时报错，已停止操作。"}})
        assert len(r["blockers"]) == 1
        assert r["blockers"][0]["source"] == "汇报"

    def test_requirement_sentences_ignored(self):
        """需求句天然含"失败/超时"，不能当卡点报出来。"""
        r = t.extract_signals([_node()], {"n1": {"result": "必须处理超时失败的情况。"}})
        assert r["blockers"] == []

    def test_negated_action_ignored(self):
        r = t.extract_signals([_node()], {"n1": {"result": "无需调整现有配置。"}})
        assert r["actions"] == []

    def test_decision_detected(self):
        r = t.extract_signals([_node()], {"n1": {"result": "这里需要您确认使用哪种配色方案。"}})
        assert len(r["decisions"]) == 1
        assert r["decisions"][0]["kind"] == "decision"

    def test_action_detected(self):
        r = t.extract_signals([_node()], {"n1": {"result": "建议后续改为增量构建。"}})
        assert len(r["actions"]) == 1

    def test_cross_category_dedup(self):
        """同一句话只归一类，否则三条信号讲一件事。"""
        r = t.extract_signals([_node()],
                              {"n1": {"result": "建议改为异步，否则会超时失败请您确认。"}})
        total = len(r["blockers"]) + len(r["decisions"]) + len(r["actions"])
        assert total == 1

    def test_description_only_for_stuck_nodes(self):
        """正常节点不看描述（那是 CEO 的指令，全是"必须/禁止"）。"""
        texts = {"n1": {"description": "执行时超时失败要重试。"}}
        assert t.extract_signals([_node(status="completed")], texts)["blockers"] == []
        assert len(t.extract_signals([_node(status="failed")], texts)["blockers"]) == 1

    @pytest.mark.parametrize("status", ["failed", "blocked", "holding"])
    def test_all_stuck_statuses_scan_description(self, status):
        texts = {"n1": {"description": "执行时超时失败要重试。"}}
        assert t.extract_signals([_node(status=status)], texts)["blockers"]

    def test_counts(self):
        r = t.extract_signals([_node()], {"n1": {"result": "执行过程中报错一次。建议重启整个服务。"}})
        assert r["counts"]["blocker"] == 1
        assert r["counts"]["action"] == 1

    def test_empty_input(self):
        r = t.extract_signals([], {})
        assert r["counts"] == {"blocker": 0, "decision": 0, "action": 0}

    def test_limit_per_category(self):
        sentences = "，".join(f"第{i}次执行报错" for i in range(20)) + "。"
        r = t.extract_signals([_node()], {"n1": {"result": sentences}})
        assert len(r["blockers"]) <= 10


# ---------------------------------------------------------------------------
# 节点摘要
# ---------------------------------------------------------------------------


class TestNodeSummary:
    def test_uses_result_first(self):
        s = t.node_summary(_node(), {"result": "完成了登录页并补上了输入校验。"})
        assert s["summary"] == "完成了登录页并补上了输入校验"

    def test_falls_back_to_description(self):
        s = t.node_summary(_node(), {"description": "请实现一个能用的计时器页面。"})
        assert s["summary"] == "请实现一个能用的计时器页面"

    def test_no_text_placeholder(self):
        assert t.node_summary(_node())["summary"] == "（员工没有留下文字结论）"

    def test_skips_title_style_fragment(self):
        """以冒号结尾的是小标题，不是结论。"""
        s = t.node_summary(_node(), {"result": "交付清单如下：\n实际完成了三处修改并全部自测。"})
        assert s["summary"] == "实际完成了三处修改并全部自测"

    def test_has_blocker_flag(self):
        assert t.node_summary(_node(), {"result": "构建失败"})["has_blocker"] is True
        assert t.node_summary(_node(), {"result": "一切正常"})["has_blocker"] is False

    def test_hold_reason_internal_code_hidden(self):
        s = t.node_summary(_node(hold_reason="stalled=1"))
        assert s["hold_reason"] == ""

    def test_hold_reason_human_kept(self):
        s = t.node_summary(_node(hold_reason="等待美术资源"))
        assert s["hold_reason"] == "等待美术资源"

    def test_numeric_fields_coerced(self):
        s = t.node_summary(_node(cost_usd="0.12", retry_count="2", stall_retry_count=None))
        assert s["cost_usd"] == 0.12
        assert s["retry_count"] == 2
        assert s["stall_retry_count"] == 0

    def test_meta_passthrough(self):
        s = t.node_summary({**_node(), "node_type": "task", "parent_id": "p",
                            "children_ids": ["c1"], "created_at": "T1"})
        assert (s["node_type"], s["parent_id"], s["children_ids"], s["created_at"]) == \
            ("task", "p", ["c1"], "T1")


# ---------------------------------------------------------------------------
# 整体报告
# ---------------------------------------------------------------------------


class TestBuildReport:
    TREE = {
        "project_id": "p1", "root_id": "n1",
        "nodes": {
            "n1": {"id": "n1", "status": "completed", "cost_usd": 0.1, "title": "总管"},
            "n2": {"id": "n2", "status": "holding", "cost_usd": 0.2,
                   "title": "做页面", "hold_reason": "等下游"},
            "n3": {"id": "n3", "status": "failed", "retry_count": 2, "title": "做图标"},
        },
    }

    def test_nodes_as_dict(self):
        r = t.build_report(self.TREE, {})
        assert r["node_count"] == 3
        assert r["root_id"] == "n1"

    def test_nodes_as_list(self):
        tree = {"nodes": list(self.TREE["nodes"].values())}
        assert t.build_report(tree, {})["node_count"] == 3

    def test_total_cost(self):
        assert t.build_report(self.TREE, {})["total_cost_usd"] == 0.3

    def test_retried_and_held(self):
        r = t.build_report(self.TREE, {})
        assert [n["node_id"] for n in r["retried_nodes"]] == ["n3"]
        assert [n["node_id"] for n in r["held_nodes"]] == ["n2"]

    def test_signals_attached(self):
        r = t.build_report(self.TREE, {"n1": {"result": "写入配置文件时报错，已回滚。"}})
        assert r["signals"]["counts"]["blocker"] >= 2

    def test_empty_tree(self):
        r = t.build_report({}, {})
        assert r["node_count"] == 0
        assert r["total_cost_usd"] == 0
