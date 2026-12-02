"""工具结果溢出的行为。

重点不是"能截断"，而是**模型能不能看到它真正要的那一行**。所以每个用例都
围绕一件事：省略之后，首尾该在的内容还在不在，提示里的定位信息说得对不对。

对照的是 DeepSeek Harness 的 dsh-spill-policy：首尾各半预算、明确报省略量、
给出精确的取回方式。
"""

from __future__ import annotations

import re

import pytest

from onemancompany.core.tool_limits import (
    DEFAULT_MAX_RESULT_SIZE,
    _split_head_tail,
    maybe_persist_result,
)


@pytest.fixture
def big_result() -> str:
    """模拟一次真实的 bash：几千行噪音，最后才是结论。"""
    noise = "\n".join(f"[{i:05d}] compiling module_part_{i}.c ... ok" for i in range(3000))
    return noise + "\n" + "=" * 60 + "\nFAILED: expected 3 got 4\nexit status 1"


def _notice_field(text: str, field: str) -> str:
    # 提示里两种写法都有："Omitted 123 bytes" 与 "stored at: <path>"
    m = re.search(rf"{field}\s*[:：]?\s*(\S+)", text)
    assert m, f"提示里没有 {field}"
    return m.group(1)


# ---------------------------------------------------------------------------
# 预算内不动
# ---------------------------------------------------------------------------


def test_within_budget_returned_verbatim():
    assert maybe_persist_result("hello", "bash") == "hello"


def test_exactly_at_budget_is_untouched(tmp_path):
    text = "x" * DEFAULT_MAX_RESULT_SIZE
    assert maybe_persist_result(text, "bash", project_dir=str(tmp_path)) == text


# ---------------------------------------------------------------------------
# 首尾都在 —— 这是本次改造的全部意义
# ---------------------------------------------------------------------------


def test_tail_conclusion_survives(big_result, tmp_path):
    """失败信息在末尾。只留头部的话，模型永远看不到它。"""
    out = maybe_persist_result(big_result, "bash", project_dir=str(tmp_path))
    assert "FAILED: expected 3 got 4" in out
    assert "exit status 1" in out


def test_head_still_present(big_result, tmp_path):
    out = maybe_persist_result(big_result, "bash", project_dir=str(tmp_path))
    assert "[00000] compiling" in out


def test_omitted_middle_is_actually_gone(big_result, tmp_path):
    """中间那段必须真的被省略，不能偷偷全塞回来。"""
    out = maybe_persist_result(big_result, "bash", project_dir=str(tmp_path))
    assert "[01500] compiling" not in out


# ---------------------------------------------------------------------------
# 预算与提示
# ---------------------------------------------------------------------------


def test_output_stays_within_budget(big_result, tmp_path):
    out = maybe_persist_result(big_result, "bash", project_dir=str(tmp_path))
    assert len(out) <= DEFAULT_MAX_RESULT_SIZE


def test_notice_reports_omitted_bytes(big_result, tmp_path):
    out = maybe_persist_result(big_result, "bash", project_dir=str(tmp_path))
    raw = int(_notice_field(out, "Omitted").replace("bytes", ""))
    total = len(big_result.encode("utf-8"))
    assert 0 < raw < total


def test_notice_carries_full_path(big_result, tmp_path):
    out = maybe_persist_result(big_result, "bash", project_dir=str(tmp_path))
    stored = _notice_field(out, "stored at")
    assert stored.endswith(".txt")
    assert str(tmp_path) in stored


def test_notice_tells_how_to_retrieve(big_result, tmp_path):
    """光给路径不够——得告诉模型 read 支持分页、可以 grep 搜。"""
    out = maybe_persist_result(big_result, "bash", project_dir=str(tmp_path))
    assert "offset=N, limit=M" in out
    assert "grep" in out


def test_persisted_file_holds_full_text(big_result, tmp_path):
    out = maybe_persist_result(big_result, "bash", project_dir=str(tmp_path))
    path = _notice_field(out, "stored at")
    with open(path, encoding="utf-8") as fh:
        assert fh.read() == big_result


def test_uses_project_dir_when_given(big_result, tmp_path):
    out = maybe_persist_result(big_result, "bash", project_dir=str(tmp_path))
    assert str(tmp_path / "tool_results") in out


# ---------------------------------------------------------------------------
# 故障降级
# ---------------------------------------------------------------------------


def test_persist_failure_returns_original(big_result):
    """存不下副本不该把一次成功的工具调用变成错误。"""
    out = maybe_persist_result(
        big_result, "bash", project_dir="Z:/definitely/does/not/exist"
    )
    assert out == big_result


# ---------------------------------------------------------------------------
# 切分细节
# ---------------------------------------------------------------------------


def test_split_does_not_cut_mid_line():
    text = "line one\nline two\nline three\n"
    head, _ = _split_head_tail(text, 20)
    # 回退到行边界，所以 head 一定是若干完整行（或以换行结尾）
    assert head == "" or head.endswith("\n") or head in text.split("\n")


def test_zero_budget_yields_no_preview(big_result, tmp_path):
    """极小预算下只留提示，不留预览——否则提示本身会把预算撑爆。"""
    out = maybe_persist_result(big_result, "bash", project_dir=str(tmp_path), max_size=400)
    assert "Omitted" in out
    assert len(out) <= 400


def test_empty_input_is_noop():
    assert maybe_persist_result("", "bash") == ""
