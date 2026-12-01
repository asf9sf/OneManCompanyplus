"""Unit tests for core.checkpoint — 统一事件流与 checkpoint。

覆盖：哈希链、截断、尾部恢复、读过滤、checkpoint 落盘、
分叉摘要生成、以及各类异常下的静默降级。
"""

from __future__ import annotations

import json
import os
import uuid
from pathlib import Path

import pytest

from onemancompany.core import checkpoint as ckpt

# 测试目录固定在 F 盘项目内，并且**不递归删除**（pytest 的 tmp_path 会清理临时目录，
# 在受限环境下会被安全策略拦截）。每个用例用 uuid 子目录隔离，用完留在原地。
_TEST_ROOT = Path(os.environ.get("OMC_TEST_TMP", "F:/jubensha2/game7/omc/_pytest_tmp"))


@pytest.fixture(autouse=True)
def _clean_cache():
    """每个用例前后都清掉全局缓存，避免跨用例串味。"""
    ckpt._reset_cache()
    ckpt._reset_dedupe()
    yield
    ckpt._reset_cache()
    ckpt._reset_dedupe()


@pytest.fixture
def scratch() -> Path:
    """一个全新的工作目录（不自动清理）。"""
    d = _TEST_ROOT / f"ckpt_{uuid.uuid4().hex[:10]}"
    d.mkdir(parents=True, exist_ok=True)
    return d


@pytest.fixture
def tmp_path() -> Path:
    """覆盖内置 tmp_path：不交给 pytest 清理，避免受限环境下的批量删除。

    tests/unit/conftest.py 的 ``_isolate_disk_writes`` 是 autouse 且依赖
    tmp_path，所以这里必须提供一个可用的实现。
    """
    d = _TEST_ROOT / f"tmp_{uuid.uuid4().hex[:10]}"
    d.mkdir(parents=True, exist_ok=True)
    return d


@pytest.fixture
def project(scratch: Path) -> Path:
    d = scratch / "iter_001"
    d.mkdir(parents=True, exist_ok=True)
    return d


# ---------------------------------------------------------------------------
# 基础路径
# ---------------------------------------------------------------------------
def test_paths_are_under_runtime(project: Path):
    assert ckpt.runtime_dir(project) == project / "runtime"
    assert ckpt.events_path(project) == project / "runtime" / "events.jsonl"
    assert ckpt.checkpoints_dir(project) == project / "runtime" / "checkpoints"


# ---------------------------------------------------------------------------
# 写入与哈希链
# ---------------------------------------------------------------------------
def test_record_event_basic(project: Path):
    e = ckpt.record_event(project, "start", node_id="n1", employee_id="00001", content="开始")
    assert e is not None
    assert e.seq == 1
    assert e.prev_hash == ckpt.GENESIS_HASH
    assert len(e.hash) == 64
    assert e.payload["content"] == "开始"

    lines = ckpt.events_path(project).read_text(encoding="utf-8").splitlines()
    assert len(lines) == 1
    obj = json.loads(lines[0])
    assert obj["seq"] == 1
    assert obj["type"] == "start"


def test_seq_increments_and_chain_links(project: Path):
    a = ckpt.record_event(project, "llm_input", node_id="n1", content="hi")
    b = ckpt.record_event(project, "llm_output", node_id="n1", content="hello")
    assert (a.seq, b.seq) == (1, 2)
    assert b.prev_hash == a.hash


def test_structured_tool_fields_are_preserved(project: Path):
    """这是第 2 条的核心：tool_args / tool_result 必须结构化保留。"""
    ckpt.record_event(
        project,
        "tool_call",
        node_id="n1",
        content={
            "tool_name": "write_file",
            "tool_args": {"path": "index.html", "content": "<html/>"},
            "content": "write_file({'path': 'index.html'})",
        },
    )
    ev = ckpt.read_events(project)[0]
    payload = ev["payload"]
    assert payload["tool_name"] == "write_file"
    assert payload["tool_args"]["path"] == "index.html"
    assert payload["event_type"] == "tool_call"


def test_long_string_is_truncated_and_marked(project: Path):
    big = "x" * (ckpt.MAX_PAYLOAD_CHARS + 500)
    ckpt.record_event(project, "tool_result", node_id="n1", content={"tool_result": big})
    payload = ckpt.read_events(project)[0]["payload"]
    assert len(payload["tool_result"]) == ckpt.MAX_PAYLOAD_CHARS
    assert "tool_result" in payload["__truncated__"]


def test_long_list_is_capped(project: Path):
    items = [f"item{i}" for i in range(120)]
    ckpt.record_event(project, "tool_result", node_id="n1", content={"rows": items})
    rows = ckpt.read_events(project)[0]["payload"]["rows"]
    assert len(rows) == 51          # 50 条 + 1 条截断说明
    assert rows[-1]["__truncated_items__"] == 70


def test_non_string_content_is_coerced(project: Path):
    ckpt.record_event(project, "result", node_id="n1", content=12345)
    assert ckpt.read_events(project)[0]["payload"]["content"] == "12345"


def test_record_event_ignores_empty_inputs(project: Path):
    assert ckpt.record_event("", "start", content="x") is None
    assert ckpt.record_event(project, "", content="x") is None


def test_record_event_swallows_write_errors(project: Path, monkeypatch):
    def boom(*a, **k):
        raise OSError("disk full")

    monkeypatch.setattr("builtins.open", boom)
    assert ckpt.record_event(project, "start", content="x") is None


# ---------------------------------------------------------------------------
# 尾部恢复（服务重启后 seq 不能重来）
# ---------------------------------------------------------------------------
def test_seq_resumes_from_disk_after_cache_reset(project: Path):
    ckpt.record_event(project, "start", content="a")
    ckpt.record_event(project, "start", content="b")
    ckpt._reset_cache()
    e = ckpt.record_event(project, "start", content="c")
    assert e.seq == 3


def test_scan_tail_tolerates_half_written_line(project: Path):
    ckpt.record_event(project, "start", content="a")
    path = ckpt.events_path(project)
    with open(path, "a", encoding="utf-8") as f:
        f.write('{"seq": 2, "type": "broken"')      # 半条，无换行无收尾
    ckpt._reset_cache()
    e = ckpt.record_event(project, "start", content="b")
    assert e.seq == 2                                 # 从可解析的最后一条续上
    assert e.prev_hash != ckpt.GENESIS_HASH


def test_scan_tail_on_missing_or_empty_file(scratch: Path):
    assert ckpt._scan_tail_state(scratch / "nope.jsonl") == (0, ckpt.GENESIS_HASH)
    empty = scratch / "empty.jsonl"
    empty.write_text("", encoding="utf-8")
    assert ckpt._scan_tail_state(empty) == (0, ckpt.GENESIS_HASH)


# ---------------------------------------------------------------------------
# 读取与过滤
# ---------------------------------------------------------------------------
def test_read_events_filters(project: Path):
    ckpt.record_event(project, "tool_call", node_id="n1", content={"tool_name": "ls"})
    ckpt.record_event(project, "tool_result", node_id="n1", content="ok")
    ckpt.record_event(project, "tool_call", node_id="n2", content={"tool_name": "cat"})

    assert len(ckpt.read_events(project)) == 3
    assert len(ckpt.read_events(project, event_type="tool_call")) == 2
    assert len(ckpt.read_events(project, node_id="n1")) == 2
    assert len(ckpt.read_events(project, after_seq=2)) == 1
    assert len(ckpt.read_events(project, limit=1)) == 1
    assert ckpt.read_events(project, limit=1)[0]["seq"] == 3   # limit 取最近 N 条


def test_read_events_skips_malformed_lines(project: Path):
    ckpt.record_event(project, "start", content="a")
    with open(ckpt.events_path(project), "a", encoding="utf-8") as f:
        f.write("not json\n")
    assert len(ckpt.read_events(project)) == 1


def test_read_events_on_missing_dir(scratch: Path):
    assert ckpt.read_events(scratch / "nope") == []
    assert ckpt.count_events(scratch / "nope") == 0


def test_count_events(project: Path):
    ckpt.record_event(project, "start", content="a")
    ckpt.record_event(project, "start", content="b")
    assert ckpt.count_events(project) == 2


# ---------------------------------------------------------------------------
# 哈希链校验
# ---------------------------------------------------------------------------
def test_verify_chain_ok(project: Path):
    for i in range(3):
        ckpt.record_event(project, "start", node_id="n1", content=str(i))
    result = ckpt.verify_chain(project)
    assert result["ok"] is True
    assert result["checked"] == 3


def test_verify_chain_detects_tampering(project: Path):
    ckpt.record_event(project, "start", content="a")
    ckpt.record_event(project, "start", content="b")
    path = ckpt.events_path(project)
    lines = path.read_text(encoding="utf-8").splitlines()
    obj = json.loads(lines[0])
    obj["payload"]["content"] = "被改过"
    lines[0] = json.dumps(obj, ensure_ascii=False)
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    result = ckpt.verify_chain(project)
    assert result["ok"] is False
    assert result["reason"] == "hash_mismatch"


def test_verify_chain_detects_broken_link(project: Path):
    ckpt.record_event(project, "start", content="a")
    ckpt.record_event(project, "start", content="b")
    path = ckpt.events_path(project)
    lines = path.read_text(encoding="utf-8").splitlines()
    obj = json.loads(lines[1])
    obj["prev_hash"] = "f" * 64
    lines[1] = json.dumps(obj, ensure_ascii=False)
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")

    assert ckpt.verify_chain(project)["reason"] == "prev_hash_mismatch"


def test_verify_chain_on_missing_file(scratch: Path):
    assert ckpt.verify_chain(scratch / "nope")["reason"] == "no_events"


def test_verify_chain_on_bad_json(project: Path):
    ckpt.events_path(project).parent.mkdir(parents=True, exist_ok=True)
    ckpt.events_path(project).write_text("{bad\n", encoding="utf-8")
    assert ckpt.verify_chain(project)["reason"] == "bad_json"


# ---------------------------------------------------------------------------
# Checkpoint
# ---------------------------------------------------------------------------
def test_should_checkpoint():
    assert ckpt.should_checkpoint("tool_result")
    assert ckpt.should_checkpoint("result")
    assert ckpt.should_checkpoint("error")
    assert not ckpt.should_checkpoint("llm_output")


def test_snapshot_checkpoint_records_tool_sequence(project: Path):
    ckpt.record_event(project, "tool_call", node_id="n1", content={"tool_name": "ls"})
    e = ckpt.record_event(project, "tool_result", node_id="n1", content={"tool_name": "ls", "tool_result": "ok"})
    cp = ckpt.snapshot_checkpoint(project, "n1", "00001", e)

    assert cp is not None
    assert cp["seq"] == e.seq
    assert cp["tool_calls"] == ["ls"]
    assert cp["last_tool"] == "ls"
    assert cp["tool_results"] == 1

    on_disk = project / "runtime" / "checkpoints" / f"{e.seq:08d}.json"
    assert on_disk.is_file()
    assert json.loads(on_disk.read_text(encoding="utf-8"))["node_id"] == "n1"


def test_snapshot_skips_without_event_or_dir(project: Path):
    assert ckpt.snapshot_checkpoint(project, "n1", "00001", None) is None
    assert ckpt.snapshot_checkpoint("", "n1", "00001", None) is None


def test_list_and_latest_checkpoint(project: Path):
    for i in range(3):
        ckpt.record_event(project, "tool_call", node_id="n1", content={"tool_name": f"t{i}"})
        e = ckpt.record_event(project, "tool_result", node_id="n1", content="ok")
        ckpt.snapshot_checkpoint(project, "n1", "00001", e)

    items = ckpt.list_checkpoints(project, node_id="n1")
    assert len(items) == 3
    assert items[0]["seq"] > items[-1]["seq"]        # 倒序
    assert ckpt.list_checkpoints(project, limit=2).__len__() == 2
    assert ckpt.latest_checkpoint(project, "n1")["seq"] == items[0]["seq"]


def test_list_checkpoints_ignores_other_nodes(project: Path):
    ckpt.record_event(project, "tool_call", node_id="n1", content={"tool_name": "a"})
    e1 = ckpt.record_event(project, "tool_result", node_id="n1", content="ok")
    ckpt.snapshot_checkpoint(project, "n1", "1", e1)

    ckpt.record_event(project, "tool_call", node_id="n2", content={"tool_name": "b"})
    e2 = ckpt.record_event(project, "tool_result", node_id="n2", content="ok")
    ckpt.snapshot_checkpoint(project, "n2", "2", e2)

    assert len(ckpt.list_checkpoints(project, node_id="n1")) == 1
    assert len(ckpt.list_checkpoints(project)) == 2


def test_list_checkpoints_on_missing_dir(scratch: Path):
    assert ckpt.list_checkpoints(scratch / "nope") == []
    assert ckpt.latest_checkpoint(scratch / "nope") is None


def test_list_checkpoints_skips_corrupt_file(project: Path):
    out = ckpt.checkpoints_dir(project)
    out.mkdir(parents=True, exist_ok=True)
    (out / "00000001.json").write_text("{broken", encoding="utf-8")
    assert ckpt.list_checkpoints(project) == []


# ---------------------------------------------------------------------------
# 分叉摘要
# ---------------------------------------------------------------------------
def test_build_resume_brief_includes_completed_steps(project: Path):
    ckpt.record_event(project, "tool_call", node_id="n1",
                      content={"tool_name": "ls", "tool_args": {"dir_path": "x"}})
    e1 = ckpt.record_event(project, "tool_result", node_id="n1", content="ok")
    ckpt.snapshot_checkpoint(project, "n1", "00001", e1)

    ckpt.record_event(project, "llm_output", node_id="n1", content="接下来我要写文件")
    ckpt.record_event(project, "tool_call", node_id="n1",
                      content={"tool_name": "write_file", "tool_args": {"path": "a.html"}})
    e2 = ckpt.record_event(project, "tool_result", node_id="n1", content="written")
    ckpt.snapshot_checkpoint(project, "n1", "00001", e2)

    brief = ckpt.build_resume_brief(project, "n1", e2.seq)
    assert brief is not None
    assert brief["tool_call_count"] == 2
    assert "ls" in brief["brief"]
    assert "write_file" in brief["brief"]
    assert brief["last_output"] == "接下来我要写文件"
    assert brief["checkpoint"]["seq"] == e2.seq


def test_build_resume_brief_returns_none_for_unknown_node(project: Path):
    ckpt.record_event(project, "tool_call", node_id="n1", content={"tool_name": "ls"})
    assert ckpt.build_resume_brief(project, "nope", 1) is None


def test_build_resume_brief_elides_old_steps(project: Path):
    for i in range(25):
        ckpt.record_event(project, "tool_call", node_id="n1", content={"tool_name": f"tool{i}"})
    last = ckpt.record_event(project, "tool_result", node_id="n1", content="ok")

    brief = ckpt.build_resume_brief(project, "n1", last.seq)
    assert brief["tool_call_count"] == 25
    assert "省略" in brief["brief"]
    assert "tool0" not in brief["brief"]        # 最早的被裁掉


def test_resume_prompt_appends_correction(project: Path):
    ckpt.record_event(project, "tool_call", node_id="n1", content={"tool_name": "ls"})
    e = ckpt.record_event(project, "tool_result", node_id="n1", content="ok")
    brief = ckpt.build_resume_brief(project, "n1", e.seq)

    prompt = ckpt.resume_prompt(brief, "需求是单文件，不要拆成多个文件")
    assert "已完成 1 步" in prompt
    assert "上级纠正意见" in prompt
    assert "单文件" in prompt
    assert "不要重复已完成的步骤" in prompt


def test_resume_prompt_without_correction(project: Path):
    ckpt.record_event(project, "tool_call", node_id="n1", content={"tool_name": "ls"})
    e = ckpt.record_event(project, "tool_result", node_id="n1", content="ok")
    brief = ckpt.build_resume_brief(project, "n1", e.seq)
    prompt = ckpt.resume_prompt(brief, "   ")
    assert "上级纠正意见" not in prompt


# ---------------------------------------------------------------------------
# 摘要工具的边界
# ---------------------------------------------------------------------------
def test_summarize_tool_call_variants():
    assert ckpt._summarize_tool_call({"tool_name": "ls", "tool_args": {"a": 1, "b": 2, "c": 3}}) == "ls(a=1, b=2)"
    assert ckpt._summarize_tool_call({"tool_name": "ping"}) == "ping"
    assert "fallback" in ckpt._summarize_tool_call({"content": "fallback text"})
    assert ckpt._summarize_tool_call({}) == ""


def test_maybe_commit_skips_non_artifact_tools(project: Path):
    assert ckpt._maybe_commit_artifacts(project, "n1", ["ls", "cat"]) is None


def test_maybe_commit_is_silent_when_git_missing(project: Path):
    """迭代目录没有 .git 时不应抛错。"""
    assert ckpt._maybe_commit_artifacts(project, "n1", ["write_file"]) is None


def test_reset_cache_specific_path(project: Path):
    ckpt.record_event(project, "start", content="a")
    ckpt._reset_cache(project)
    key = str(ckpt.events_path(project))
    assert key not in ckpt._SEQ_CACHE


# ---------------------------------------------------------------------------
# 边角分支（把覆盖率缺口补齐）
# ---------------------------------------------------------------------------
def test_event_to_dict(project: Path):
    e = ckpt.record_event(project, "start", node_id="n1", content="x")
    d = e.to_dict()
    assert d["seq"] == e.seq
    assert d["type"] == "start"
    assert d["payload"]["content"] == "x"


def test_truncate_keeps_non_string_values(project: Path):
    """dict 里的数字/布尔不应被当成字符串处理。"""
    ckpt.record_event(
        project, "tool_result", node_id="n1",
        content={"count": 42, "ok": True, "nested": {"n": 7}},
    )
    payload = ckpt.read_events(project)[0]["payload"]
    assert payload["count"] == 42
    assert payload["ok"] is True
    assert payload["nested"]["n"] == 7


def test_scan_tail_when_file_has_no_json_lines(scratch: Path):
    path = scratch / "nojson.jsonl"
    path.write_text("just text\nmore text\n", encoding="utf-8")
    assert ckpt._scan_tail_state(path) == (0, ckpt.GENESIS_HASH)


def test_scan_tail_when_all_lines_unparsable(scratch: Path):
    path = scratch / "broken.jsonl"
    path.write_text('{broken one\n{broken two\n', encoding="utf-8")
    assert ckpt._scan_tail_state(path) == (0, ckpt.GENESIS_HASH)


def test_read_events_skips_blank_lines(project: Path):
    ckpt.record_event(project, "start", content="a")
    with open(ckpt.events_path(project), "a", encoding="utf-8") as f:
        f.write("\n\n   \n")
    assert len(ckpt.read_events(project)) == 1


def test_verify_chain_skips_blank_lines(project: Path):
    ckpt.record_event(project, "start", content="a")
    with open(ckpt.events_path(project), "a", encoding="utf-8") as f:
        f.write("\n")
    assert ckpt.verify_chain(project)["ok"] is True


def test_build_resume_brief_with_corrupt_checkpoint_file(project: Path):
    ckpt.record_event(project, "tool_call", node_id="n1", content={"tool_name": "ls"})
    e = ckpt.record_event(project, "tool_result", node_id="n1", content="ok")

    cp_dir = ckpt.checkpoints_dir(project)
    cp_dir.mkdir(parents=True, exist_ok=True)
    (cp_dir / f"{e.seq:08d}.json").write_text("{corrupt", encoding="utf-8")

    brief = ckpt.build_resume_brief(project, "n1", e.seq)
    assert brief is not None
    assert brief["checkpoint"] is None          # 损坏文件被忽略，不抛错


# ---------------------------------------------------------------------------
# 上游重复上报去重
#
# LangGraph 的 astream_events 会把同一个工具的结束报两次：先报原始返回值，
# 再包成 ToolMessage 的 content='...' 报第二遍。不去重的话事件流直接翻倍。
# ---------------------------------------------------------------------------

_RAW_RESULT = "{'status': 'ok', 'path': 'F:////proj////index.html'}"
_TM_RESULT = 'content=\'{"status": "ok", "path": "F:////////proj////////index.html"}\''


def _result_event(project: Path, tool: str, result: str, node: str = "n1"):
    return ckpt.record_event(
        project,
        "tool_result",
        node_id=node,
        content={"tool_name": tool, "tool_result": result, "content": f"{tool} → {result}"},
    )


def test_toolmessage_duplicate_is_dropped(project: Path):
    first = _result_event(project, "read", _RAW_RESULT)
    second = _result_event(project, "read", _TM_RESULT)

    assert first is not None
    assert second is None                       # 第二遍被丢掉
    assert len(ckpt.read_events(project)) == 1
    assert ckpt.verify_chain(project)["ok"] is True


def test_two_real_calls_are_both_kept(project: Path):
    """同一工具真的连调两次：两条原始结果都要保留，只丢各自的重复。"""
    a1 = _result_event(project, "read", _RAW_RESULT)
    d1 = _result_event(project, "read", _TM_RESULT)
    a2 = _result_event(project, "read", _RAW_RESULT)
    d2 = _result_event(project, "read", _TM_RESULT)

    assert a1 is not None and a2 is not None
    assert d1 is None and d2 is None
    kept = [e for e in ckpt.read_events(project) if e["type"] == "tool_result"]
    assert len(kept) == 2


def test_toolmessage_without_prior_result_is_kept(project: Path):
    """万一 ToolMessage 先到（前面没有同名原始结果），不能丢，否则丢信息。"""
    ev = _result_event(project, "read", _TM_RESULT)
    assert ev is not None
    assert len(ckpt.read_events(project)) == 1


def test_different_tools_do_not_interfere(project: Path):
    assert _result_event(project, "read", _RAW_RESULT) is not None
    # 另一个工具的 ToolMessage 形态不应被 read 的记录误伤
    other = _result_event(project, "grep_search", _TM_RESULT)
    assert other is not None


def test_other_event_types_are_never_deduped(project: Path):
    """tool_call 重复出现（真的连调两次同名工具）必须都保留。"""
    for _ in range(2):
        ev = ckpt.record_event(
            project, "tool_call", node_id="n1",
            content={"tool_name": "read", "tool_args": {"file_path": "a"}},
        )
        assert ev is not None
    assert len([e for e in ckpt.read_events(project) if e["type"] == "tool_call"]) == 2


def test_dedupe_window_expiry(project: Path, monkeypatch):
    """时间窗过期后，ToolMessage 形态视为新信息，保留。"""
    assert _result_event(project, "read", _RAW_RESULT) is not None
    monkeypatch.setattr(ckpt, "_DEDUPE_WINDOW_SEC", -1.0)
    assert _result_event(project, "read", _TM_RESULT) is not None


def test_reset_dedupe_clears_state(project: Path):
    _result_event(project, "read", _RAW_RESULT)
    ckpt._reset_dedupe()
    assert _result_event(project, "read", _TM_RESULT) is not None


def test_fingerprint_ignores_quote_style_and_escapes():
    raw = ckpt._result_fingerprint({"tool_result": "{'status': 'ok', 'n': 1}"})
    tm = ckpt._result_fingerprint({"tool_result": 'content=\'{"status": "ok", "n": 1}\''})
    assert raw == tm
    assert "status" in raw


def test_fingerprint_falls_back_to_text(project: Path):
    assert ckpt._result_fingerprint({"tool_result": "plain text 结果"}) == "plain text 结果"
    assert ckpt._result_fingerprint({"tool_result": None}) == ""


def test_try_parse_result_handles_quoted_and_broken():
    assert ckpt._try_parse_result('"{\\"a\\": 1}"') == '{"a": 1}'
    assert ckpt._try_parse_result("not a literal {") is None
    assert ckpt._try_parse_result("") is None


def test_result_text_handles_non_string():
    assert ckpt._result_text({"tool_result": {"a": 1}}) == "{'a': 1}"
    assert ckpt._result_text({"tool_result": None}) == ""


def test_fingerprint_handles_unserializable_and_backslashes():
    # literal_eval 能把 {'a', 'b'} 解析成 set，json.dumps 会失败 → 走文本兜底
    fp = ckpt._result_fingerprint({"tool_result": "{'a', 'b'}"})
    assert isinstance(fp, str) and fp

    # 解析不出来的文本里带双层反斜杠 → 归一化成单层
    double = chr(92) * 2
    fp2 = ckpt._result_fingerprint({"tool_result": "path C:" + double + "dir not json"})
    assert double not in fp2


def test_record_event_accepts_explicit_ts(project: Path):
    """导入历史记录时要能指定原始时间戳，否则整段时间线会挤在同一秒。"""
    ev = ckpt.record_event(project, "start", node_id="n1", content="hi",
                           ts="2026-11-01T09:30:00.123456")
    assert ev is not None
    assert ev.ts == "2026-11-01T09:30:00.123456"
    ev2 = ckpt.record_event(project, "start", node_id="n1", content="hi2")
    assert ev2 is not None
    assert ev2.ts != ev.ts
