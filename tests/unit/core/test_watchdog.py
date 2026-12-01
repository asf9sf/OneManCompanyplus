"""过程监护的判定逻辑。

重点不在"函数能跑通"，而在**不误报**：看板一旦喊"方向错了"，用户就会
动手打断，误报的代价远高于漏报。所以每个判断都配一条"不该报"的反例。
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from onemancompany.core import checkpoint as ckpt
from onemancompany.core import watchdog as w


@pytest.fixture(autouse=True)
def _clear_cache():
    """事件文件缓存是模块级的，用例之间必须隔离。"""
    w._reset_event_cache()
    yield
    w._reset_event_cache()


# ---------------------------------------------------------------------------
# 参数与工具名解析
# ---------------------------------------------------------------------------


class TestDigPath:
    def test_direct_key(self):
        assert w._dig_path({"file_path": "/a/b.html"}) == "/a/b.html"

    def test_priority_order(self):
        """file_path 比 path 更具体，应优先。"""
        assert w._dig_path({"path": "/x", "file_path": "/y"}) == "/y"

    def test_nested_dict(self):
        assert w._dig_path({"args": {"path": "/n/c.js"}}) == "/n/c.js"

    def test_string_form(self):
        assert w._dig_path("read({'file_path': '/s/d.py'})") == "/s/d.py"

    def test_string_without_path(self):
        assert w._dig_path("no path here") == ""

    def test_empty_values_skipped(self):
        assert w._dig_path({"file_path": "  ", "path": "/ok"}) == "/ok"

    def test_not_a_path_returns_empty(self):
        assert w._dig_path(123) == ""
        assert w._dig_path(None) == ""


class TestNormTool:
    def test_lowercase(self):
        assert w._norm_tool("Write") == "write"

    def test_strip_namespace(self):
        assert w._norm_tool("functions.read_file") == "read_file"

    def test_empty(self):
        assert w._norm_tool("") == ""
        assert w._norm_tool(None) == ""


class TestParseLiteralCall:
    def test_json_args(self):
        name, args = w._parse_literal_call('read({"file_path": "/a.html"})')
        assert name == "read"
        assert args == {"file_path": "/a.html"}

    def test_python_literal_args(self):
        name, args = w._parse_literal_call("write({'file_path': '/b.py', 'n': 2})")
        assert name == "write"
        assert args == {"file_path": "/b.py", "n": 2}

    def test_no_args(self):
        assert w._parse_literal_call("list_colleagues()") == ("list_colleagues", {})

    def test_unparsable_falls_back_to_path(self):
        """参数不是合法字面量时，至少要能抠出路径，不能整条丢掉。"""
        name, args = w._parse_literal_call("write(file_path='/c.md', broken=)")
        assert name == "write"
        assert args.get("file_path") == "/c.md"

    def test_unparsable_without_path(self):
        assert w._parse_literal_call("bash(rm -rf /tmp)") == ("bash", {})

    def test_dict_content_passthrough(self):
        name, args = w._parse_literal_call(
            {"tool_name": "edit", "tool_args": {"file_path": "/d.ts"}}
        )
        assert name == "edit"
        assert args == {"file_path": "/d.ts"}

    def test_non_call_string(self):
        assert w._parse_literal_call("just some text") == ("", {})

    def test_non_dict_json(self):
        assert w._parse_literal_call("read([1,2])") == ("read", {})


# ---------------------------------------------------------------------------
# 旧日志读取（兼容老项目）
# ---------------------------------------------------------------------------


class TestReadExecutionLog:
    def test_missing_file(self, tmp_path):
        assert w._read_execution_log(tmp_path / "nope.log") == []

    def test_dedupes_tool_result(self, tmp_path):
        """execution.log 里同一条结果会写两遍，读的时候就要去重。"""
        p = tmp_path / "execution.log"
        p.write_text(
            "\n".join([
                json.dumps({"type": "tool_call", "content": "read({})"}),
                json.dumps({"type": "tool_result", "content": "same"}),
                json.dumps({"type": "tool_result", "content": "same"}),
                json.dumps({"type": "tool_result", "content": "other"}),
            ]),
            encoding="utf-8",
        )
        rows = w._read_execution_log(p)
        assert [r["type"] for r in rows].count("tool_result") == 2

    def test_skips_broken_and_blank_lines(self, tmp_path):
        p = tmp_path / "execution.log"
        p.write_text('{"type": "x"}\n\n{broken\n', encoding="utf-8")
        assert len(w._read_execution_log(p)) == 1

    def test_keeps_ts(self, tmp_path):
        p = tmp_path / "execution.log"
        p.write_text(json.dumps({"type": "tool_call", "content": "ls({})", "ts": "T1"}),
                     encoding="utf-8")
        assert w._read_execution_log(p)[0]["ts"] == "T1"


class TestReadDebugTrace:
    def _write(self, path: Path, rec: dict) -> None:
        path.write_text(json.dumps(rec, ensure_ascii=False) + "\n", encoding="utf-8")

    def test_restores_call_and_result(self, tmp_path):
        p = tmp_path / "debug_trace.jsonl"
        self._write(p, {
            "node_id": "n1", "ts": "T",
            "messages": [
                {"role": "assistant", "tool_calls": [
                    {"function": {"name": "write", "arguments": '{"file_path": "/a.js"}'}}]},
                {"role": "tool", "content": "ok"},
            ],
        })
        rows = w._read_debug_trace(p, "n1")
        assert rows[0] == {"type": "tool_call", "tool": "write", "path": "/a.js",
                           "args": {"file_path": "/a.js"}, "ts": "T"}
        assert rows[1]["type"] == "tool_result"
        assert rows[1]["content"] == "ok"
        assert rows[1]["tool"] == "write"

    def test_filters_by_node(self, tmp_path):
        p = tmp_path / "debug_trace.jsonl"
        self._write(p, {"node_id": "other", "messages": [
            {"tool_calls": [{"function": {"name": "read", "arguments": "{}"}}]}]})
        assert w._read_debug_trace(p, "mine") == []

    def test_list_content_joined(self, tmp_path):
        p = tmp_path / "debug_trace.jsonl"
        self._write(p, {"messages": [
            {"tool_calls": [{"function": {"name": "read", "arguments": "{}"}}]},
            {"role": "tool", "content": ["a", "b"]},
        ]})
        assert w._read_debug_trace(p)[1]["content"] == "a b"

    def test_dict_arguments_and_flat_name(self, tmp_path):
        p = tmp_path / "debug_trace.jsonl"
        self._write(p, {"messages": [
            {"tool_calls": [{"name": "Edit", "function": {"arguments": {"path": "/z"}}}]}]})
        rows = w._read_debug_trace(p)
        assert rows[0]["tool"] == "edit"
        assert rows[0]["path"] == "/z"

    def test_unparsable_arguments_kept_as_string(self, tmp_path):
        p = tmp_path / "debug_trace.jsonl"
        self._write(p, {"messages": [
            {"tool_calls": [{"function": {"name": "bash", "arguments": "!not json"}}]}]})
        rows = w._read_debug_trace(p)
        assert rows[0]["tool"] == "bash"
        assert rows[0]["path"] == ""

    def test_result_without_pending_call(self, tmp_path):
        p = tmp_path / "debug_trace.jsonl"
        self._write(p, {"messages": [{"role": "tool", "content": "orphan"}]})
        assert w._read_debug_trace(p)[0]["tool"] == ""

    def test_skips_broken_lines_and_non_list_messages(self, tmp_path):
        p = tmp_path / "debug_trace.jsonl"
        p.write_text('{broken\n' + json.dumps({"messages": "not-a-list"}) + "\n",
                     encoding="utf-8")
        assert w._read_debug_trace(p) == []

    def test_non_dict_message_skipped(self, tmp_path):
        p = tmp_path / "debug_trace.jsonl"
        self._write(p, {"messages": ["str", None,
                                     {"tool_calls": [{"function": {"name": "ls",
                                                                   "arguments": "{}"}}]}]})
        assert len(w._read_debug_trace(p)) == 1

    def test_missing_file(self, tmp_path):
        assert w._read_debug_trace(tmp_path / "none.jsonl") == []


# ---------------------------------------------------------------------------
# 统一事件流（新数据源）
# ---------------------------------------------------------------------------


class TestUnifiedEvents:
    def _project(self, tmp_path: Path, events: list[dict]) -> Path:
        """把事件逐条写进真实的事件流，走的是生产写入路径。"""
        pdir = tmp_path / "proj"
        pdir.mkdir(parents=True, exist_ok=True)
        for e in events:
            ckpt.record_event(pdir, e["type"], node_id=e.get("node_id", ""),
                              employee_id="00001", content=e.get("payload"))
        return pdir

    def test_reads_structured_fields(self, tmp_path):
        pdir = self._project(tmp_path, [
            {"type": "tool_call", "node_id": "n1",
             "payload": {"tool_name": "write", "tool_args": {"file_path": "/a.html"}}},
        ])
        rows = w._read_unified_events(pdir, "n1")
        assert rows == [{"type": "tool_call", "tool": "write", "path": "/a.html",
                         "args": {"file_path": "/a.html"}, "ts": rows[0]["ts"]}]

    def test_duplicate_result_dropped(self, tmp_path):
        """一次调用报两遍结果（原始 repr + ToolMessage）只保留一条。"""
        pdir = self._project(tmp_path, [
            {"type": "tool_call", "node_id": "n1",
             "payload": {"tool_name": "read", "tool_args": {"file_path": "/a"}}},
            {"type": "tool_result", "node_id": "n1",
             "payload": {"tool_name": "read", "tool_result": "{'status': 'ok'}"}},
            {"type": "tool_result", "node_id": "n1",
             "payload": {"tool_name": "read", "tool_result": "content='{\"status\": \"ok\"}'"}},
        ])
        rows = w._read_unified_events(pdir, "n1")
        assert [r["type"] for r in rows] == ["tool_call", "tool_result"]

    def test_out_of_order_results_still_paired(self, tmp_path):
        """两个调用并发时结果可能乱序，配对要靠工具名而不是位置。"""
        pdir = self._project(tmp_path, [
            {"type": "tool_call", "node_id": "n",
             "payload": {"tool_name": "read", "tool_args": {"path": "/a"}}},
            {"type": "tool_call", "node_id": "n",
             "payload": {"tool_name": "list_colleagues", "tool_args": {}}},
            {"type": "tool_result", "node_id": "n",
             "payload": {"tool_name": "list_colleagues", "tool_result": "[]"}},
            {"type": "tool_result", "node_id": "n",
             "payload": {"tool_name": "read", "tool_result": "{}"}},
        ])
        rows = w._read_unified_events(pdir, "n")
        assert sum(1 for r in rows if r["type"] == "tool_result") == 2

    def test_orphan_result_without_call_name(self, tmp_path):
        """老事件没记 tool_name —— 有等待中的调用就按队首认领。"""
        pdir = self._project(tmp_path, [
            {"type": "tool_call", "node_id": "n",
             "payload": {"tool_name": "read", "tool_args": {}}},
            {"type": "tool_result", "node_id": "n", "payload": {"tool_result": "{}"}},
        ])
        rows = w._read_unified_events(pdir, "n")
        assert rows[1]["tool"] == "read"

    def test_result_without_any_call_kept_once(self, tmp_path):
        pdir = self._project(tmp_path, [
            {"type": "tool_result", "node_id": "n",
             "payload": {"tool_name": "bash", "tool_result": "x"}},
            {"type": "tool_result", "node_id": "n",
             "payload": {"tool_name": "bash", "tool_result": "x"}},
        ])
        assert len(w._read_unified_events(pdir, "n")) == 1

    def test_call_without_tool_name_parsed_from_literal(self, tmp_path):
        pdir = self._project(tmp_path, [
            {"type": "tool_call", "node_id": "n",
             "payload": {"content": "write({'file_path': '/x.py'})"}},
        ])
        rows = w._read_unified_events(pdir, "n")
        assert rows[0]["tool"] == "write"
        assert rows[0]["path"] == "/x.py"

    def test_result_object_payload_stringified(self, tmp_path):
        pdir = self._project(tmp_path, [
            {"type": "tool_call", "node_id": "n", "payload": {"tool_name": "read"}},
            {"type": "tool_result", "node_id": "n",
             "payload": {"tool_name": "read", "tool_result": {"status": "ok"}}},
        ])
        rows = w._read_unified_events(pdir, "n")
        assert "status" in rows[1]["content"]

    def test_other_nodes_ignored(self, tmp_path):
        pdir = self._project(tmp_path, [
            {"type": "tool_call", "node_id": "a", "payload": {"tool_name": "read"}},
            {"type": "tool_call", "node_id": "b", "payload": {"tool_name": "write"}},
        ])
        assert [r["tool"] for r in w._read_unified_events(pdir, "a")] == ["read"]

    def test_result_without_content_is_empty(self, tmp_path):
        """有的工具不返回结果体，取文本时不能炸。"""
        pdir = self._project(tmp_path, [
            {"type": "tool_call", "node_id": "n", "payload": {"tool_name": "read"}},
            {"type": "tool_result", "node_id": "n", "payload": {"tool_name": "read"}},
        ])
        assert w._read_unified_events(pdir, "n")[1]["content"] == ""

    def test_non_dict_payload_tolerated(self, tmp_path):
        """手写/旧版本的事件流里 payload 可能不是对象，不能因此整段丢掉。"""
        pdir = tmp_path / "p"
        (pdir / "runtime").mkdir(parents=True)
        (pdir / "runtime" / "events.jsonl").write_text("\n".join([
            json.dumps({"seq": 1, "type": "tool_call", "node_id": "n", "payload": "junk"}),
            json.dumps({"seq": 2, "type": "tool_call", "node_id": "n",
                        "payload": {"tool_name": "read"}}),
        ]), encoding="utf-8")
        rows = w._read_unified_events(pdir, "n")
        assert [r["tool"] for r in rows] == ["", "read"]

    def test_non_payload_events_ignored(self, tmp_path):
        pdir = self._project(tmp_path, [
            {"type": "llm_output", "node_id": "n"},
            {"type": "tool_call", "node_id": "n", "payload": {"tool_name": "read"}},
        ])
        assert len(w._read_unified_events(pdir, "n")) == 1

    def test_no_events_file(self, tmp_path):
        assert w._load_raw_events(tmp_path / "empty") == []
        assert w._read_unified_events(tmp_path / "empty", "n") == []

    def test_cache_reused_and_invalidated(self, tmp_path):
        pdir = self._project(tmp_path, [
            {"type": "tool_call", "node_id": "n", "payload": {"tool_name": "read"}},
        ])
        assert len(w._load_raw_events(pdir)) == 1
        cached = w._load_raw_events(pdir)
        assert cached is not None
        # 追加事件后缓存必须失效，否则看板会一直显示旧状态
        ckpt.record_event(pdir, "tool_call", node_id="n", content={"tool_name": "write"})
        assert len(w._load_raw_events(pdir)) == 2

    def test_cache_keyed_by_file(self, tmp_path):
        p1 = self._project(tmp_path / "a", [
            {"type": "tool_call", "node_id": "n", "payload": {"tool_name": "read"}}])
        p2 = self._project(tmp_path / "b", [
            {"type": "tool_call", "node_id": "n", "payload": {"tool_name": "read"}},
            {"type": "tool_call", "node_id": "n", "payload": {"tool_name": "write"}}])
        assert len(w._load_raw_events(p1)) == 1
        assert len(w._load_raw_events(p2)) == 2

    def test_cache_evicts_when_full(self, tmp_path, monkeypatch):
        """服务长跑会看很多项目，缓存不能无限涨。"""
        monkeypatch.setattr(w, "_EVENT_CACHE_MAX", 4)
        for i in range(6):
            pdir = self._project(tmp_path / f"p{i}", [
                {"type": "tool_call", "node_id": "n", "payload": {"tool_name": "read"}}])
            w._load_raw_events(pdir)
        assert len(w._EVENT_CACHE) <= 4


class TestCollectEvents:
    def test_prefers_unified_stream(self, tmp_path):
        pdir = tmp_path / "p"
        pdir.mkdir()
        # 旧日志里有一条 read
        (pdir / "nodes" / "n").mkdir(parents=True)
        (pdir / "nodes" / "n" / "execution.log").write_text(
            json.dumps({"type": "tool_call", "content": "read({'file_path': '/old'})"}),
            encoding="utf-8")
        ckpt.record_event(pdir, "tool_call", node_id="n",
                          content={"tool_name": "write", "tool_args": {"file_path": "/new"}})
        rows = w.collect_events(pdir, "n")
        assert [r["tool"] for r in rows] == ["write"]

    def test_falls_back_to_legacy_logs(self, tmp_path):
        pdir = tmp_path / "p"
        (pdir / "nodes" / "n").mkdir(parents=True)
        (pdir / "nodes" / "n" / "execution.log").write_text(
            json.dumps({"type": "tool_call", "content": "read({'file_path': '/old'})"}),
            encoding="utf-8")
        rows = w.collect_events(pdir, "n")
        assert rows[0]["tool"] == "read"
        assert rows[0]["path"] == "/old"

    def test_merges_debug_trace_without_duplicating(self, tmp_path):
        """两套旧日志都提到同一次写入时，只算一次。"""
        pdir = tmp_path / "p"
        (pdir / "nodes" / "n").mkdir(parents=True)
        (pdir / "nodes" / "n" / "execution.log").write_text(
            json.dumps({"type": "tool_call", "content": "write({'file_path': '/a.js'})"}),
            encoding="utf-8")
        (pdir / "debug_trace.jsonl").write_text(json.dumps({
            "node_id": "n",
            "messages": [
                {"tool_calls": [{"function": {"name": "write",
                                              "arguments": '{"file_path": "/a.js"}'}}]},
                {"tool_calls": [{"function": {"name": "read",
                                              "arguments": '{"file_path": "/b.js"}'}}]},
            ],
        }) + "\n", encoding="utf-8")
        rows = w.collect_events(pdir, "n")
        calls = [r for r in rows if r["type"] == "tool_call"]
        assert len(calls) == 2
        assert {c["tool"] for c in calls} == {"write", "read"}

    def test_empty_project(self, tmp_path):
        assert w.collect_events(tmp_path / "nothing", "n") == []

    def test_legacy_tool_result_kept(self, tmp_path):
        pdir = tmp_path / "p"
        (pdir / "nodes" / "n").mkdir(parents=True)
        (pdir / "nodes" / "n" / "execution.log").write_text("\n".join([
            json.dumps({"type": "tool_call", "content": "bash({'command': 'ls'})"}),
            json.dumps({"type": "tool_result", "content": "file.txt"}),
        ]), encoding="utf-8")
        rows = w.collect_events(pdir, "n")
        assert [r["type"] for r in rows] == ["tool_call", "tool_result"]
        assert rows[1]["content"] == "file.txt"


# ---------------------------------------------------------------------------
# 方向判断
# ---------------------------------------------------------------------------


def _call(tool: str, path: str = "", **args) -> dict:
    return {"type": "tool_call", "tool": tool, "path": path,
            "args": args or ({"file_path": path} if path else {}), "ts": ""}


class TestIsExecutorTask:
    @pytest.mark.parametrize("req", [
        "实现番茄钟网页：单文件 index.html",
        "番茄钟网页应用",
        "写一个 index.html",
        "开发一个小程序",
        "重构计时逻辑",
    ])
    def test_executor(self, req):
        assert w._is_executor_task(req) is True

    @pytest.mark.parametrize("req", [
        "",
        "验收交付物是否符合要求",
        "复核上游交付的规格书",
        "拆解需求并分派任务",
        "输出一份调研报告",
    ])
    def test_non_executor(self, req):
        assert w._is_executor_task(req) is False

    def test_child_failure_notice_ignored(self):
        assert w._is_executor_task("[Child Task Failure] 下游实现失败") is False

    def test_exec_word_beats_non_exec(self):
        """既要评审又要改代码时，按执行岗算 —— 它确实会动手。"""
        assert w._is_executor_task("复核并修复 index.html 的问题") is True

    def test_review_node_with_copied_downstream_requirements(self):
        """评审节点的描述会把下游需求整段抄进来（实测两万字）。

        全文匹配必然捞到"写入文件"这类动词，于是评审岗被判成执行岗，
        再被报「读了很多次却不动手」—— 这条用例锁住这个真实误报。
        """
        req = ("以下子任务需要评审：\n\n" + "子任务说明行。\n" * 80
               + "下游要求：写入文件后需要复核，并在报告里给出结论。")
        assert len(req) > w._HEAD_CHARS + 100
        assert w._is_executor_task(req) is False

    def test_executor_keyword_past_header_still_detected(self):
        """关键词落在开头附近时要认出来，别把主旨判丢了。"""
        req = "实现一个番茄钟：单文件 index.html，" + "细节说明。" * 200
        assert w._is_executor_task(req) is True


class TestCheckDirection:
    def test_single_file_split(self):
        ops = [_call("write", "/a.html"), _call("write", "/b.js"),
               _call("write", "/c.css")]
        issues = w._check_direction("番茄钟网页，要求单文件", ops)
        assert any("单文件" in i["title"] for i in issues)

    def test_single_file_two_files_ok(self):
        ops = [_call("write", "/a.html"), _call("write", "/b.js")]
        assert not any("单文件" in i["title"] for i in w._check_direction("单文件", ops))

    def test_web_without_html(self):
        # 用 .js 而不是 .py：.py 属于"脚本交付"，本来就不该判成跑偏
        ops = [_call("write", "/main.js")]
        issues = w._check_direction("做一个网页页面", ops)
        assert any("没有写 HTML" in i["title"] for i in issues)

    def test_web_with_html_ok(self):
        ops = [_call("write", "/index.html")]
        assert not any("没有写 HTML" in i["title"] for i in w._check_direction("做一个网页", ops))

    def test_doc_task_allowed_to_write_md(self):
        """写规格稿的任务产出 .md 是正常交付，不能判成"没写 HTML"。"""
        ops = [_call("write", "/spec.md")]
        assert w._check_direction("输出网页的设计稿与说明", ops) == []

    def test_script_delivery_allowed(self):
        """美术/脚本岗产出 png、py 也正常。"""
        ops = [_call("write", "/icon.png")]
        assert w._check_direction("给页面出图标资源", ops) == []

    def test_rework_exempt(self):
        ops = [_call("write", "/main.py")]
        assert w._check_direction("返工修复页面问题", ops) == []

    def test_existing_html_in_workspace_exempts(self, tmp_path):
        """工作区本来就有 html，改源码不算"没写 HTML"。"""
        (tmp_path / "index.html").write_text("<html/>", encoding="utf-8")
        ops = [_call("write", "/main.py")]
        assert w._check_direction("优化页面性能", ops, tmp_path) == []

    def test_workspace_scan_skips_node_dirs(self, tmp_path):
        """nodes/ 下的是历史产物，不能当成"工作区已有成品"。"""
        d = tmp_path / "nodes" / "n1"
        d.mkdir(parents=True)
        (d / "old.html").write_text("<html/>", encoding="utf-8")
        ops = [_call("write", "/main.js")]
        issues = w._check_direction("做一个网页", ops, tmp_path)
        assert any("没有写 HTML" in i["title"] for i in issues)

    def test_repeated_rewrite_flagged(self):
        ops = [_call("write", "/a.js") for _ in range(5)]
        issues = w._check_direction("写个脚本", ops)
        assert any("重写 5 次" in i["title"] for i in issues)

    def test_edit_not_counted_as_rewrite(self):
        """edit 是改一行，正常开发里改多次不算问题。"""
        ops = [_call("write", "/a.js")] + [_call("edit", "/a.js") for _ in range(6)]
        assert not any("重写" in i["title"] for i in w._check_direction("写个脚本", ops))

    def test_four_rewrites_under_threshold(self):
        ops = [_call("write", "/a.js") for _ in range(4)]
        assert not any("重写" in i["title"] for i in w._check_direction("写个脚本", ops))

    def test_non_executor_never_flagged(self):
        """验收岗写了三个文件也不该被套上"单文件"要求。"""
        ops = [_call("write", f"/{i}.html") for i in range(4)]
        assert w._check_direction("验收单文件的交付物", ops) == []

    def test_no_requirement_or_ops(self):
        assert w._check_direction("", [_call("write", "/a.html")]) == []
        assert w._check_direction("做个网页", []) == []

    def test_goal_section_narrowing(self):
        """背景段落里的"页面"不算交付要求，只看目标段。"""
        req = "产品是给设计师用的工具，风格是暗色。\n唯一目标：产出数据统计脚本"
        ops = [_call("write", "/stat.py")]
        assert not any("没有写 HTML" in i["title"] for i in w._check_direction(req, ops))

    def test_admin_tools_not_counted_as_writes(self):
        ops = [_call("dispatch_child", ""), _call("write", "/a.html")]
        issues = w._check_direction("单文件网页", ops)
        assert not any("单文件" in i["title"] for i in issues)


# ---------------------------------------------------------------------------
# 遗漏判断
# ---------------------------------------------------------------------------


class TestCheckGaps:
    def test_missing_feature_flagged(self):
        issues = w._check_gaps("25 分钟专注，5 分钟休息", "<html>nothing</html>",
                               [_call("write", "/a.html")])
        assert {i["evidence"] for i in issues} == {"专注时长", "休息时长"}

    def test_present_feature_not_flagged(self):
        html = "<div>25</div><script>const FOCUS=1; const BREAK=1; Notification;</script>"
        issues = w._check_gaps("25 分钟专注，5 分钟休息，需要通知", html,
                               [_call("write", "/a.html")])
        assert [i["evidence"] for i in issues] == []

    def test_optional_feature_is_medium(self):
        issues = w._check_gaps("要有重置按钮", "<html/>", [_call("write", "/a.html")])
        assert issues[0]["severity"] == "medium"

    def test_important_feature_is_high(self):
        issues = w._check_gaps("25 分钟专注", "<html/>", [_call("write", "/a.html")])
        assert issues[0]["severity"] == "high"

    def test_review_node_skipped(self):
        assert w._check_gaps("验收 25 分钟专注的实现", "<html/>", [_call("w", "/a")]) == []

    def test_no_writes_skipped(self):
        """派活/调研岗不负责实现，不该考核功能要素。"""
        assert w._check_gaps("25 分钟专注", "<html/>", []) == []

    def test_missing_artifact_skipped(self):
        assert w._check_gaps("25 分钟专注", "") == []

    def test_no_requirement(self):
        assert w._check_gaps("", "<html/>", []) == []


# ---------------------------------------------------------------------------
# 空转判断
# ---------------------------------------------------------------------------


class TestIsFailedResult:
    @pytest.mark.parametrize("text", [
        "{'status': 'error', 'message': 'x'}",
        '{"ok": false}',
        "Command failed: npm install",
        "Permission denied",
        "Traceback (most recent call last):",
        "npm ERR! exit code 1",
    ])
    def test_failures(self, text):
        assert w._is_failed_result(text) is True

    @pytest.mark.parametrize("text", [
        "{'status': 'ok'}",
        '{"status": "success"}',
        "{'status': 'dispatched'}",
        "",
        "正常输出，但里面提到了超时怎么办",
    ])
    def test_not_failures(self, text):
        assert w._is_failed_result(text) is False

    def test_task_text_mentioning_failure_is_not_a_failure(self):
        """需求正文里写"失败如何处理"不能把正常返回判成失败。"""
        assert w._is_failed_result("已按要求补充失败重试逻辑") is False


class TestCheckStuck:
    def _res(self, text: str) -> dict:
        return {"type": "tool_result", "tool": "", "content": text, "ts": ""}

    def test_three_failures_medium(self):
        ops = [self._res("{'status': 'error'}") for _ in range(3)]
        issues = w._check_stuck(ops, "实现网页")
        assert issues[0]["severity"] == "medium"

    def test_six_failures_high(self):
        ops = [self._res("{'status': 'error'}") for _ in range(6)]
        issues = w._check_stuck(ops, "实现网页")
        assert issues[0]["severity"] == "high"

    def test_two_failures_silent(self):
        ops = [self._res("{'status': 'error'}") for _ in range(2)]
        assert w._check_stuck(ops, "实现网页") == []

    def test_read_only_executor_flagged(self):
        ops = [_call("read", f"/f{i}.html") for i in range(8)]
        issues = w._check_stuck(ops, "实现番茄钟网页")
        assert any("一次都没动手写" in i["title"] for i in issues)

    def test_reads_with_write_not_flagged(self):
        ops = [_call("read", f"/f{i}.html") for i in range(8)] + [_call("write", "/a.html")]
        assert w._check_stuck(ops, "实现网页") == []

    def test_shell_rescues_read_only(self):
        """bash 常被用来生成文件，有 shell 动作就不算干等。"""
        ops = [_call("read", f"/f{i}") for i in range(8)] + [_call("bash")]
        assert w._check_stuck(ops, "实现网页") == []

    def test_manager_not_flagged(self):
        """派活/预算岗本来就不写代码。"""
        ops = [_call("list_colleagues") for _ in range(8)] + [_call("dispatch_child")]
        assert w._check_stuck(ops, "分派任务给下属") == []

    def test_review_role_not_flagged(self):
        ops = [_call("read", f"/f{i}") for i in range(9)]
        assert w._check_stuck(ops, "复核交付物是否符合要求") == []

    def test_empty_ops(self):
        assert w._check_stuck([]) == []


# ---------------------------------------------------------------------------
# 人话翻译与实时流
# ---------------------------------------------------------------------------


class TestLabels:
    def test_known_tool(self):
        assert w._tool_label("dispatch_child") == "派活"

    def test_explore_prefix(self):
        assert w._tool_label("grep_search") == "找文件"
        assert w._tool_label("list_dir") == "找文件"

    def test_unknown_passthrough(self):
        assert w._tool_label("mystery_tool") == "mystery_tool"

    def test_empty(self):
        assert w._tool_label("") == "动作"

    def test_brief_truncates(self):
        out = w._brief("x" * 200, 10)
        assert out.endswith("…") and len(out) == 11

    def test_brief_short_untouched(self):
        assert w._brief("short") == "short"

    def test_brief_collapses_whitespace(self):
        assert w._brief("a\n\t b") == "a b"


class TestStreamEvents:
    def test_translates_all_categories(self, tmp_path):
        pdir = tmp_path / "p"
        pdir.mkdir()
        for tc in ({"tool_name": "write", "tool_args": {"file_path": "/d/index.html"}},
                   {"tool_name": "edit_file", "tool_args": {"file_path": "/d/a.js"}},
                   {"tool_name": "read", "tool_args": {"file_path": "/d/b.js"}},
                   {"tool_name": "read_node_detail", "tool_args": {"node_id": "x"}},
                   {"tool_name": "bash", "tool_args": {"command": "npm test"}},
                   {"tool_name": "dispatch_child", "tool_args": {"title": "做图标"}},
                   {"tool_name": "mystery", "tool_args": {}},
                   {"tool_name": "bash", "tool_args": {}}):
            ckpt.record_event(pdir, "tool_call", node_id="n", content=tc)
        rows = w.stream_events(pdir, "n")
        kinds = [r["kind"] for r in rows]
        assert kinds == ["write", "write", "read", "read", "shell", "admin", "other", "shell"]
        assert "index.html" in rows[0]["text"]
        assert rows[1]["text"].startswith("改文件")
        assert "npm test" in rows[4]["text"]
        assert "做图标" in rows[5]["text"]
        assert rows[7]["text"] == "跑命令"

    def test_limit_keeps_tail(self, tmp_path):
        pdir = tmp_path / "p"
        pdir.mkdir()
        for i in range(10):
            ckpt.record_event(pdir, "tool_call", node_id="n",
                              content={"tool_name": "read",
                                       "tool_args": {"file_path": f"/f{i}.js"}})
        rows = w.stream_events(pdir, "n", limit=3)
        assert len(rows) == 3
        assert "f9.js" in rows[-1]["text"]

    def test_ignores_results(self, tmp_path):
        pdir = tmp_path / "p"
        pdir.mkdir()
        ckpt.record_event(pdir, "tool_result", node_id="n", content={"tool_result": "x"})
        assert w.stream_events(pdir, "n") == []


# ---------------------------------------------------------------------------
# 产物核对与整体组装
# ---------------------------------------------------------------------------


class TestPickArtifact:
    def test_prefers_index_html(self, tmp_path):
        (tmp_path / "other.html").write_text("other", encoding="utf-8")
        (tmp_path / "index.html").write_text("index", encoding="utf-8")
        assert w._pick_artifact(tmp_path) == ("index.html", "index")

    def test_falls_back_to_markdown(self, tmp_path):
        (tmp_path / "README.md").write_text("# hi", encoding="utf-8")
        assert w._pick_artifact(tmp_path)[0] == "README.md"

    def test_skips_nodes_dir(self, tmp_path):
        d = tmp_path / "nodes"
        d.mkdir()
        (d / "index.html").write_text("x", encoding="utf-8")
        assert w._pick_artifact(tmp_path) == ("", "")

    def test_debug_trace_not_treated_as_artifact(self, tmp_path):
        """debug_trace.jsonl 是日志不是产物，拾取产物时要跳过。"""
        (tmp_path / "debug_trace.jsonl").write_text("{}", encoding="utf-8")
        assert w._pick_artifact(tmp_path) == ("", "")

    def test_missing_dir(self, tmp_path):
        assert w._pick_artifact(tmp_path / "nope") == ("", "")


class TestAnalyzeNode:
    def test_no_events(self, tmp_path):
        r = w.analyze_node(tmp_path / "p", "n", "做个网页")
        assert r["has_process"] is False
        assert r["steps"] == 0
        assert r["counts"] == {"writes": 0, "reads": 0, "high": 0, "medium": 0}

    def test_counts_and_sorting(self, tmp_path):
        pdir = tmp_path / "p"
        pdir.mkdir()
        (pdir / "index.html").write_text("<html/>", encoding="utf-8")
        for _ in range(3):
            ckpt.record_event(pdir, "tool_result", node_id="n",
                              content={"tool_name": "read",
                                       "tool_result": "{'status': 'error'}"})
        ckpt.record_event(pdir, "tool_call", node_id="n",
                          content={"tool_name": "write",
                                   "tool_args": {"file_path": "/d/main.py"}})
        r = w.analyze_node(pdir, "n", "做一个网页，单文件")
        assert r["has_process"] is True
        assert r["steps"] == 1
        assert r["counts"]["writes"] == 1
        assert r["artifact"] == "index.html"
        sev = [i["severity"] for i in r["issues"]]
        assert sev == sorted(sev, key=lambda s: {"high": 0, "medium": 1}.get(s, 2))
        assert all(i["node_id"] == "n" for i in r["issues"])

    def test_clean_run_has_no_issues(self, tmp_path):
        pdir = tmp_path / "p"
        pdir.mkdir()
        (pdir / "index.html").write_text(
            "<html lang=\"zh-CN\">25 FOCUS BREAK 重置 count Notification</html>",
            encoding="utf-8")
        ckpt.record_event(pdir, "tool_call", node_id="n",
                          content={"tool_name": "write",
                                   "tool_args": {"file_path": "/d/index.html"}})
        r = w.analyze_node(pdir, "n", "单文件番茄钟：25 分钟专注、5 分钟休息、重置、轮次、通知")
        assert r["issues"] == []
