"""core/agent_state —— 图状态持久化（断点续跑）的单元测试。"""

from __future__ import annotations

import json

import pytest

from onemancompany.core import agent_state

# 收集阶段先抓住原始实现（autouse fixture 会把它替换掉）
_ORIGINAL_RUNTIME_DIR = agent_state._runtime_dir


@pytest.fixture(autouse=True)
def _isolated_runtime(tmp_path, monkeypatch):
    """把登记表与 sqlite 都指到临时目录，别碰真实 DATA_ROOT。"""
    monkeypatch.setattr(agent_state, "_runtime_dir", lambda: tmp_path)
    monkeypatch.delenv(agent_state.ENV_DISABLE, raising=False)
    yield tmp_path


class TestRuntimeDir:
    def test_paths_live_under_data_root(self, monkeypatch, tmp_path):
        from onemancompany.core import config as cfg

        monkeypatch.setattr(agent_state, "_runtime_dir", _ORIGINAL_RUNTIME_DIR)
        monkeypatch.setattr(cfg, "DATA_ROOT", tmp_path)

        assert agent_state.state_db_path() == tmp_path / "runtime" / agent_state.DB_FILENAME
        assert agent_state.registry_path() == tmp_path / "runtime" / agent_state.REGISTRY_FILENAME


class TestEnabled:
    def test_default_on(self):
        assert agent_state.enabled() is True

    @pytest.mark.parametrize("value", ["0", "false", "OFF", "no", " False "])
    def test_can_be_disabled(self, monkeypatch, value):
        monkeypatch.setenv(agent_state.ENV_DISABLE, value)
        assert agent_state.enabled() is False

    @pytest.mark.parametrize("value", ["1", "true", "on", "yes", ""])
    def test_truthy_values(self, monkeypatch, value):
        monkeypatch.setenv(agent_state.ENV_DISABLE, value)
        assert agent_state.enabled() is True


class TestThreadRegistry:
    def test_record_then_read(self):
        agent_state.record_thread("n1", "t1")
        assert agent_state.thread_for("n1") == "t1"

    def test_unknown_node_is_empty(self):
        assert agent_state.thread_for("nope") == ""

    def test_blank_inputs_ignored(self):
        agent_state.record_thread("", "t1")
        agent_state.record_thread("n1", "")
        assert agent_state.thread_for("n1") == ""

    def test_re_recording_moves_to_tail(self):
        for i in range(3):
            agent_state.record_thread(f"n{i}", f"t{i}")
        agent_state.record_thread("n0", "t0b")
        data = json.loads(agent_state.registry_path().read_text(encoding="utf-8"))
        assert list(data["threads"]) == ["n1", "n2", "n0"]
        assert data["threads"]["n0"] == "t0b"

    def test_registry_capped(self, monkeypatch):
        monkeypatch.setattr(agent_state, "MAX_REGISTRY_ENTRIES", 3)
        for i in range(6):
            agent_state.record_thread(f"n{i}", f"t{i}")
        data = json.loads(agent_state.registry_path().read_text(encoding="utf-8"))
        assert len(data["threads"]) == 3
        assert "n0" not in data["threads"]
        assert "n5" in data["threads"]

    def test_corrupt_registry_tolerated(self, _isolated_runtime):
        agent_state.registry_path().write_text("{not json", encoding="utf-8")
        assert agent_state.thread_for("n1") == ""
        agent_state.record_thread("n1", "t1")
        assert agent_state.thread_for("n1") == "t1"

    def test_non_dict_registry_tolerated(self, _isolated_runtime):
        agent_state.registry_path().write_text("[1,2,3]", encoding="utf-8")
        assert agent_state.thread_for("n1") == ""

    def test_reset_for_tests_removes_file(self):
        agent_state.record_thread("n1", "t1")
        assert agent_state.registry_path().exists()
        agent_state.reset_for_tests()
        assert not agent_state.registry_path().exists()


class TestResolveThreadId:
    def test_new_node_gets_fresh_thread(self):
        tid = agent_state.resolve_thread_id("n1")
        assert tid
        assert agent_state.thread_for("n1") == tid
        assert agent_state.resolve_thread_id("n2") != tid

    def test_anonymous_execution_gets_thread_without_registry(self):
        tid = agent_state.resolve_thread_id("")
        assert tid
        assert agent_state.thread_for("") == ""

    def test_bind_resume_requires_source_thread(self):
        assert agent_state.bind_resume("new", "missing") is False
        assert agent_state.resume_source("new") == ""

    def test_resume_reuses_source_thread(self):
        src_tid = agent_state.resolve_thread_id("origin")
        assert agent_state.bind_resume("branch", "origin") is True
        assert agent_state.resume_source("branch") == "origin"

        reused = agent_state.resolve_thread_id("branch")
        assert reused == src_tid
        assert agent_state.thread_for("branch") == src_tid

    def test_resume_falls_back_when_source_lost(self):
        agent_state.resolve_thread_id("origin")
        assert agent_state.bind_resume("branch", "origin") is True
        # 源节点的 thread 被裁掉（例如登记表被清理）→ 退回新 thread
        data = json.loads(agent_state.registry_path().read_text(encoding="utf-8"))
        data["threads"].pop("origin", None)
        agent_state.registry_path().write_text(json.dumps(data), encoding="utf-8")

        tid = agent_state.resolve_thread_id("branch")
        assert tid
        assert tid != ""

    def test_clear_resume(self):
        agent_state.resolve_thread_id("origin")
        agent_state.bind_resume("branch", "origin")
        agent_state.clear_resume("branch")
        assert agent_state.resume_source("branch") == ""
        # 清掉绑定后就是全新 thread
        assert agent_state.resolve_thread_id("branch") != agent_state.thread_for("origin")

    def test_clear_resume_noop(self):
        agent_state.clear_resume("nobody")  # 不该抛异常


class TestCheckpointer:
    async def test_disabled_returns_none(self, monkeypatch):
        monkeypatch.setenv(agent_state.ENV_DISABLE, "0")
        assert await agent_state.acquire() is None

    async def test_acquire_and_release_roundtrip(self, _isolated_runtime):
        saver = await agent_state.acquire()
        assert saver is not None
        assert agent_state.state_db_path().exists()
        await agent_state.release(saver)

    async def test_release_none_is_noop(self):
        await agent_state.release(None)

    async def test_acquire_degrades_on_broken_path(self, monkeypatch):
        monkeypatch.setattr(
            agent_state, "_runtime_dir", lambda: __import__("pathlib").Path("\0bad")
        )
        assert await agent_state.acquire() is None
