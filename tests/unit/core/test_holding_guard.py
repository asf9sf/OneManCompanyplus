"""HOLDING 防自增殖：巡检任务不得再生 holding，空标记不得空转。

起因是一次真实事故：某员工的 holding 巡检任务把 ``__HOLDING:interval=5m``
又交了上去，系统把它当成新的 holding，于是挂了一条新的 5 分钟 cron。
下一轮巡检再派生一条……7 天下来单个 task 被巡检 67 次、跨 9 个 task_id，
cron 从 1 条长到 5 条，每 5 分钟派一次活，派出去的任务全部进不了队列。
"""

from __future__ import annotations

from contextlib import ExitStack
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from onemancompany.core.task_lifecycle import TaskPhase
from onemancompany.core.task_tree import TaskTree
from onemancompany.core.vessel import (
    EmployeeManager,
    LaunchResult,
    ScheduleEntry,
    _has_actionable_holding_meta,
    _is_holding_probe,
    _parse_holding_metadata,
    _strip_holding_prefix,
)


# ---------------------------------------------------------------------------
# 纯函数
# ---------------------------------------------------------------------------


class TestIsHoldingProbe:
    """巡检任务的描述由 watchdog 生成，前缀固定。"""

    def test_generic_holding_probe(self):
        assert _is_holding_probe("[cron:holding_abc123] [holding_check] 你有一个任务在等") is True

    def test_reply_poller_probe(self):
        assert _is_holding_probe("[cron:reply_abc123] [reply_poll] 检查邮件线程") is True

    def test_leading_whitespace(self):
        assert _is_holding_probe("  \n[cron:holding_x] y") is True

    def test_ordinary_task_is_not_probe(self):
        assert _is_holding_probe("实现一个番茄钟页面") is False

    def test_other_cron_is_not_probe(self):
        """别的 cron（日报、看门狗）不算 holding 巡检。"""
        assert _is_holding_probe("[cron:daily_report] 写日报") is False

    def test_empty_and_none(self):
        assert _is_holding_probe("") is False
        assert _is_holding_probe(None) is False


class TestHasActionableHoldingMeta:
    """只有 interval 等于没说等什么。"""

    def test_empty_dict(self):
        assert _has_actionable_holding_meta({}) is False

    def test_none(self):
        assert _has_actionable_holding_meta(None) is False

    def test_only_interval(self):
        assert _has_actionable_holding_meta({"interval": "5m"}) is False

    def test_thread_id(self):
        assert _has_actionable_holding_meta({"thread_id": "t1"}) is True

    def test_no_watchdog_still_counts(self):
        """no_watchdog=1 说明有明确语义，只是不需要看门狗。"""
        assert _has_actionable_holding_meta({"no_watchdog": "1"}) is True

    def test_interval_plus_condition(self):
        assert _has_actionable_holding_meta({"interval": "1m", "ceo_request": "n1"}) is True

    def test_blank_key_ignored(self):
        assert _has_actionable_holding_meta({"  ": "x"}) is False


class TestStripHoldingPrefix:
    def test_strips_first_line(self):
        assert _strip_holding_prefix("__HOLDING:interval=5m\n实际内容") == "实际内容"

    def test_prefix_only(self):
        assert _strip_holding_prefix("__HOLDING:interval=5m") == ""

    def test_no_prefix_untouched(self):
        assert _strip_holding_prefix("普通结果") == "普通结果"

    def test_none(self):
        assert _strip_holding_prefix(None) == ""


class TestParseHoldingMetadata:
    """原有解析保持不变，空载荷返回 {} 而不是 None —— 这条边界正是事故入口。"""

    def test_bare_prefix_returns_empty_dict(self):
        assert _parse_holding_metadata("__HOLDING:") == {}

    def test_kv_pairs(self):
        assert _parse_holding_metadata("__HOLDING:interval=5m,thread_id=t1\nbody") == {
            "interval": "5m",
            "thread_id": "t1",
        }

    def test_no_prefix(self):
        assert _parse_holding_metadata("done") is None


# ---------------------------------------------------------------------------
# _execute_task 接线
# ---------------------------------------------------------------------------


def _setup(tmp_path, description="root"):
    tree = TaskTree(project_id="p1")
    root = tree.create_root(employee_id="e1", description=description)
    tree_path = tmp_path / "task_tree.yaml"
    tree.save(tree_path)
    entry = ScheduleEntry(node_id=root.id, tree_path=str(tree_path))
    return tree, root, entry


async def _run(mgr, emp_id, entry, tree, output=None):
    with ExitStack() as stack:
        stack.enter_context(patch("onemancompany.core.task_tree.get_tree", return_value=tree))
        ms = stack.enter_context(patch("onemancompany.core.vessel.company_state"))
        eb = stack.enter_context(patch("onemancompany.core.vessel.event_bus"))
        mst = stack.enter_context(patch("onemancompany.core.vessel._store"))
        stack.enter_context(
            patch("onemancompany.core.skill_hooks.run_hooks", new_callable=AsyncMock, return_value=[])
        )
        stack.enter_context(patch("onemancompany.core.task_tree.save_tree_async"))
        ms.employees = {emp_id: MagicMock(status="w")}
        eb.publish = AsyncMock()
        mst.save_employee_runtime = AsyncMock()
        mst.load_employee.return_value = {"id": emp_id}
        await mgr._execute_task(emp_id, entry)


class TestProbeDoesNotSpawnHolding:
    """事故主因：巡检任务回报「还在等」，不能再挂一条 cron。"""

    @pytest.mark.asyncio
    async def test_probe_reporting_holding_does_not_spawn_watchdog(self, tmp_path):
        tree, root, entry = _setup(
            tmp_path, description="[cron:holding_aaa] [holding_check] 检查条件是否满足"
        )
        mgr = EmployeeManager()
        exec_ = MagicMock()
        exec_.execute = AsyncMock(return_value=LaunchResult(output="__HOLDING:interval=5m\n还在等"))
        exec_.is_ready.return_value = True
        mgr.register("e1", exec_)

        spawned = []
        with patch.object(mgr, "_setup_holding_watchdog_by_id", side_effect=lambda *a, **k: spawned.append(a)):
            await _run(mgr, "e1", entry, tree, "__HOLDING:interval=5m\n还在等")

        assert spawned == [], "巡检任务不该派生新的 watchdog"
        # 巡检任务本身正常结束，不再挂着 HOLDING
        assert root.status in (TaskPhase.COMPLETED.value, TaskPhase.FINISHED.value)

    @pytest.mark.asyncio
    async def test_probe_result_prefix_removed(self, tmp_path):
        tree, root, entry = _setup(tmp_path, description="[cron:reply_bbb] [reply_poll] 查邮件")
        mgr = EmployeeManager()
        exec_ = MagicMock()
        exec_.execute = AsyncMock(return_value=LaunchResult(output="__HOLDING:interval=1m\n线程还没回"))
        exec_.is_ready.return_value = True
        mgr.register("e1", exec_)

        await _run(mgr, "e1", entry, tree, "__HOLDING:interval=1m\n线程还没回")

        assert not (root.result or "").startswith("__HOLDING:"), "结果里不该留着 holding 标记"
        assert "线程还没回" in (root.result or "")

    @pytest.mark.asyncio
    async def test_probe_named_exactly_like_real_holding_still_guarded(self, tmp_path):
        """任务描述里出现 task_id 也算巡检，不能因为长得像正常任务就放过。"""
        tree, root, entry = _setup(
            tmp_path, description="[cron:holding_732d375288a5] [holding_check] task_id=732d375288a5"
        )
        mgr = EmployeeManager()
        exec_ = MagicMock()
        exec_.execute = AsyncMock(return_value=LaunchResult(output="__HOLDING:interval=5m"))
        exec_.is_ready.return_value = True
        mgr.register("e1", exec_)

        spawned = []
        with patch.object(mgr, "_setup_holding_watchdog_by_id", side_effect=lambda *a, **k: spawned.append(a)):
            await _run(mgr, "e1", entry, tree, "__HOLDING:interval=5m")

        assert spawned == []


class TestBoundedHoldingStillWorks:
    """真正的 HOLDING 不受影响，否则会把正常等外部条件的任务掐死。"""

    @pytest.mark.asyncio
    async def test_normal_task_with_thread_id_spawns_watchdog(self, tmp_path):
        tree, root, entry = _setup(tmp_path, description="等客户回邮件")
        mgr = EmployeeManager()
        exec_ = MagicMock()
        exec_.execute = AsyncMock(
            return_value=LaunchResult(output="__HOLDING:thread_id=t1,interval=1m\n等回复")
        )
        exec_.is_ready.return_value = True
        mgr.register("e1", exec_)

        spawned = []
        with patch.object(mgr, "_setup_holding_watchdog_by_id", side_effect=lambda *a, **k: spawned.append(a)):
            await _run(mgr, "e1", entry, tree, "__HOLDING:thread_id=t1,interval=1m\n等回复")

        assert len(spawned) == 1
        assert root.status == TaskPhase.HOLDING.value

    @pytest.mark.asyncio
    async def test_no_watchdog_flag_respected(self, tmp_path):
        tree, root, entry = _setup(tmp_path, description="等 CEO 回复")
        mgr = EmployeeManager()
        exec_ = MagicMock()
        exec_.execute = AsyncMock(
            return_value=LaunchResult(output="__HOLDING:ceo_request=n1,no_watchdog=1")
        )
        exec_.is_ready.return_value = True
        mgr.register("e1", exec_)

        spawned = []
        with patch.object(mgr, "_setup_holding_watchdog_by_id", side_effect=lambda *a, **k: spawned.append(a)):
            await _run(mgr, "e1", entry, tree, "__HOLDING:ceo_request=n1,no_watchdog=1")

        assert spawned == [], "no_watchdog 的任务不该被挂 cron"
        assert root.status == TaskPhase.HOLDING.value, "但状态仍是 HOLDING，等 routes 那边 resume"


class TestUnboundedHoldingDoesNotSpin:
    """空标记：没说等什么，挂 cron 只能空转。"""

    @pytest.mark.asyncio
    async def test_empty_holding_meta_skips_watchdog(self, tmp_path):
        tree, root, entry = _setup(tmp_path, description="某个任务")
        mgr = EmployeeManager()
        exec_ = MagicMock()
        exec_.execute = AsyncMock(return_value=LaunchResult(output="__HOLDING:"))
        exec_.is_ready.return_value = True
        mgr.register("e1", exec_)

        spawned = []
        with patch.object(mgr, "_setup_holding_watchdog_by_id", side_effect=lambda *a, **k: spawned.append(a)):
            await _run(mgr, "e1", entry, tree, "__HOLDING:")

        assert spawned == [], "没说等什么就不该挂 5 分钟空巡检"
        assert root.status == TaskPhase.HOLDING.value, "任务仍留在 HOLDING，交给超时清扫兜底"

    @pytest.mark.asyncio
    async def test_interval_only_skips_watchdog(self, tmp_path):
        tree, root, entry = _setup(tmp_path, description="某个任务")
        mgr = EmployeeManager()
        exec_ = MagicMock()
        exec_.execute = AsyncMock(return_value=LaunchResult(output="__HOLDING:interval=5m"))
        exec_.is_ready.return_value = True
        mgr.register("e1", exec_)

        spawned = []
        with patch.object(mgr, "_setup_holding_watchdog_by_id", side_effect=lambda *a, **k: spawned.append(a)):
            await _run(mgr, "e1", entry, tree, "__HOLDING:interval=5m")

        assert spawned == []
        assert root.status == TaskPhase.HOLDING.value
