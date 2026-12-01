"""员工执行与图状态检查点的接线测试（base.py 的 thread 串联）。"""

from __future__ import annotations

import pytest

from onemancompany.agents import base as base_mod
from onemancompany.core import agent_state


class _FakeGraph:
    """最小可用的 compiled graph 替身：记录 config，不产生事件。"""

    def __init__(self):
        self.configs: list[dict] = []
        self.invocations: list[dict] = []

    async def ainvoke(self, payload, config=None):
        self.configs.append(config or {})
        self.invocations.append(payload)
        return {"messages": []}

    async def astream_events(self, payload, version="v2", config=None):
        self.configs.append(config or {})
        self.invocations.append(payload)
        return
        yield  # pragma: no cover - 让函数成为异步生成器


class _Runner(base_mod.EmployeeAgent):
    """直接用 EmployeeAgent 的 run()/run_streamed()，只把外围副作用换成桩。"""

    role = "engineer"

    def __init__(self) -> None:
        # 不调 super().__init__：它要读 store 里的员工档案，这里不需要
        self.employee_id = "00010"
        self.status = ""
        self.traces: list = []

    def _build_full_prompt(self) -> str:
        return "SYSTEM"

    def _set_status(self, status) -> None:
        self.status = status

    async def _publish(self, *args, **kwargs) -> None:  # noqa: D401 - 不关心事件
        return None

    def _write_debug_trace(self, *args, **kwargs) -> None:
        self.traces.append((args, kwargs))

    def _get_model_name(self) -> str:
        return "fake-model"


@pytest.fixture
def runner():
    r = _Runner()
    r._agent_tools = []
    r._agent = _FakeGraph()
    return r


@pytest.fixture(autouse=True)
def _no_llm(monkeypatch):
    """任何一次 _refresh_agent 都拿假图，别真的去调模型。"""
    graph = _FakeGraph()
    monkeypatch.setattr(base_mod, "make_llm", lambda eid: object())
    monkeypatch.setattr(base_mod, "create_react_agent", lambda *a, **k: graph)
    monkeypatch.setattr(
        base_mod.BaseAgentRunner, "_extract_and_record_usage", lambda self, r: {}
    )
    monkeypatch.setattr(
        base_mod.BaseAgentRunner, "_record_overhead", lambda *a, **k: None, raising=False
    )
    return graph


class TestRefreshAgent:
    def test_passes_checkpointer(self, runner, monkeypatch):
        seen = {}

        def _fake_create(model, tools, **kwargs):
            seen.update(kwargs)
            return _FakeGraph()

        monkeypatch.setattr(base_mod, "make_llm", lambda eid: object())
        monkeypatch.setattr(base_mod, "create_react_agent", _fake_create)

        marker = object()
        runner._refresh_agent(checkpointer=marker)
        assert seen["checkpointer"] is marker

    def test_no_checkpointer_keeps_old_signature(self, runner, monkeypatch):
        seen = {}

        def _fake_create(model, tools, **kwargs):
            seen.update(kwargs)
            return _FakeGraph()

        monkeypatch.setattr(base_mod, "make_llm", lambda eid: object())
        monkeypatch.setattr(base_mod, "create_react_agent", _fake_create)

        runner._refresh_agent()
        assert "checkpointer" not in seen

    def test_skips_without_tools(self, runner, monkeypatch):
        runner._agent_tools = None
        old = runner._agent
        monkeypatch.setattr(
            base_mod, "create_react_agent", lambda *a, **k: pytest.fail("不该重建")
        )
        runner._refresh_agent()
        assert runner._agent is old


class TestCurrentNodeId:
    def test_reads_context_var(self):
        from onemancompany.core.agent_loop import _current_task_id

        token = _current_task_id.set("node-abc")
        try:
            assert _Runner()._current_node_id() == "node-abc"
        finally:
            _current_task_id.reset(token)

    def test_empty_when_no_task(self):
        assert _Runner()._current_node_id() == ""


class TestRunThreadWiring:
    async def test_run_uses_resolved_thread(self, runner, monkeypatch):
        monkeypatch.setattr(agent_state, "resolve_thread_id", lambda nid: "tid-1")
        acquired: list = []

        async def _acquire():
            acquired.append(True)
            return None

        async def _release(_saver):
            return None

        monkeypatch.setattr(agent_state, "acquire", _acquire)
        monkeypatch.setattr(agent_state, "release", _release)

        await runner.run("do it")

        assert acquired == [True]
        assert runner._agent.configs[-1]["configurable"]["thread_id"] == "tid-1"

    async def test_explicit_thread_id_wins(self, runner, monkeypatch):
        def _boom(_nid):  # pragma: no cover - 不该被调用
            raise AssertionError("显式传了 thread_id 就不该再查登记表")

        monkeypatch.setattr(agent_state, "resolve_thread_id", _boom)

        async def _acquire():
            return None

        async def _release(_saver):
            return None

        monkeypatch.setattr(agent_state, "acquire", _acquire)
        monkeypatch.setattr(agent_state, "release", _release)

        await runner.run("do it", thread_id="explicit")
        assert runner._agent.configs[-1]["configurable"]["thread_id"] == "explicit"

    async def test_release_called_on_failure(self, runner, monkeypatch):
        released: list = []

        async def _acquire():
            return object()

        async def _release(saver):
            released.append(saver is not None)

        monkeypatch.setattr(agent_state, "resolve_thread_id", lambda nid: "tid-2")
        monkeypatch.setattr(agent_state, "acquire", _acquire)
        monkeypatch.setattr(agent_state, "release", _release)

        class _Boom:
            async def ainvoke(self, payload, config=None):
                raise RuntimeError("llm down")

        # run() 会先 _refresh_agent，所以异常图要在 create_react_agent 里给
        monkeypatch.setattr(base_mod, "create_react_agent", lambda *a, **k: _Boom())

        with pytest.raises(RuntimeError):
            await runner.run("do it")
        assert released == [True]

    async def test_run_streamed_without_logger_delegates(self, runner, monkeypatch):
        calls: list = []

        async def _fake_run(task, thread_id=None):
            calls.append((task, thread_id))
            return "ok"

        monkeypatch.setattr(runner, "run", _fake_run)
        out = await runner.run_streamed("do it", on_log=None, thread_id="tid-3")
        assert out == "ok"
        assert calls == [("do it", "tid-3")]

    async def test_run_streamed_uses_thread_config(self, runner, monkeypatch):
        monkeypatch.setattr(agent_state, "resolve_thread_id", lambda nid: "tid-stream")

        async def _acquire():
            return None

        async def _release(_saver):
            return None

        monkeypatch.setattr(agent_state, "acquire", _acquire)
        monkeypatch.setattr(agent_state, "release", _release)
        monkeypatch.setattr(runner, "_record_overhead", lambda *a, **k: None, raising=False)

        await runner.run_streamed("do it", on_log=lambda *a: None)

        assert runner._agent.configs[-1]["configurable"]["thread_id"] == "tid-stream"
