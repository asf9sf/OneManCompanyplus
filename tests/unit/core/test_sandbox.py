"""进程沙盒子系统：契约、诊断、策略、SID 派生。

真机已验证的行为（2026-12-02，Windows 11 / zh-CN）：

    写工作区内部        → rc=0，文件落地
    写工作区外部        → rc=1，stderr「拒绝访问。」，denied=True，文件不存在
    写 C 盘根目录       → 同上被拒
    read-only 写工作区  → 同样被拒（不带 --write-sid，天然更严）

这里把这些语义固化成用例，同时覆盖那些「看起来能过其实已经破了」的边界。
"""

from __future__ import annotations

import os

import pytest

from onemancompany.core.sandbox.contract import (
    ConfinedArgv,
    RunnerFailureRule,
    SandboxEnforcement,
    SandboxExecutionPolicy,
    SandboxMode,
    SandboxPolicy,
    coerce_mode,
)
from onemancompany.core.sandbox.diagnostics import (
    DENIAL_SIGNATURES,
    RUNNER_FAILURE_RULES,
    classify_runner_failure,
    is_runner_spawn_failure,
    matches_signature,
)


# ---------------------------------------------------------------------------
# 词汇
# ---------------------------------------------------------------------------


class TestVocabulary:
    def test_mode_values_are_hyphenated(self):
        """模式字面量用连字符，和配置文件、DSH 事件载荷同一套写法。"""
        assert SandboxMode.READ_ONLY.value == "read-only"
        assert SandboxMode.WORKSPACE_WRITE.value == "workspace-write"
        assert SandboxMode.DANGER_FULL_ACCESS.value == "danger-full-access"

    def test_coerce_accepts_enum_and_string(self):
        assert coerce_mode(SandboxMode.READ_ONLY) is SandboxMode.READ_ONLY
        assert coerce_mode("workspace-write") is SandboxMode.WORKSPACE_WRITE
        assert coerce_mode("  READ-ONLY  ") is SandboxMode.READ_ONLY

    def test_coerce_rejects_unknown(self):
        """配置错误要显式失败，不要「猜一个最宽松的」。"""
        with pytest.raises(ValueError, match="未知的沙盒模式"):
            coerce_mode("sandboxed")
        with pytest.raises(ValueError):
            coerce_mode("")

    def test_execution_policy_requires_root(self):
        with pytest.raises(ValueError):
            SandboxExecutionPolicy(mode=SandboxMode.READ_ONLY, workspace_root="")

    def test_execution_policy_coerces_mode(self):
        policy = SandboxExecutionPolicy(mode="read-only", workspace_root="/w")  # type: ignore[arg-type]
        assert policy.mode is SandboxMode.READ_ONLY

    def test_confined_flag(self):
        assert SandboxExecutionPolicy(SandboxMode.READ_ONLY, "/w").confined
        assert SandboxExecutionPolicy(SandboxMode.WORKSPACE_WRITE, "/w").confined
        assert not SandboxExecutionPolicy(SandboxMode.DANGER_FULL_ACCESS, "/w").confined


class TestSandboxPolicy:
    def test_rejects_full_access(self):
        """``danger-full-access`` 不该走到 confine：调用方直接原始 spawn。"""
        with pytest.raises(ValueError, match="danger-full-access"):
            SandboxPolicy(mode=SandboxMode.DANGER_FULL_ACCESS, workspace_root="/w")

    def test_accepts_confined_modes(self):
        assert SandboxPolicy(SandboxMode.READ_ONLY, "/w").mode is SandboxMode.READ_ONLY
        assert (
            SandboxPolicy(SandboxMode.WORKSPACE_WRITE, "/w").mode
            is SandboxMode.WORKSPACE_WRITE
        )


class TestConfinedArgv:
    def test_defaults_to_no_failure_rules(self):
        cv = ConfinedArgv(
            argv=("x",),
            enforcement=SandboxEnforcement.PARTIAL,
            denial_signatures=("access is denied",),
        )
        assert cv.runner_failure_rules == ()

    def test_is_frozen(self):
        cv = ConfinedArgv(("x",), SandboxEnforcement.FULL, ())
        with pytest.raises(Exception):
            cv.argv = ("y",)  # type: ignore[misc]


# ---------------------------------------------------------------------------
# 诊断：拒绝 vs runner 失败
# ---------------------------------------------------------------------------


class TestRunnerFailure:
    RULE = RunnerFailureRule(
        fatal_signatures=("windows-acl-run: ",),
        allowed_exit_codes=(127,),
    )

    def test_matches_signature_with_gated_exit(self):
        match = classify_runner_failure(127, "windows-acl-run: bad args\n", (self.RULE,))
        assert match is not None
        assert "bad args" in match.detail

    def test_exit_code_gate_rejects_other_codes(self):
        """被约束的命令自己也可能以 128 退出，甚至自己打出这一行签名。"""
        assert classify_runner_failure(128, "windows-acl-run: x\n", (self.RULE,)) is None

    def test_zero_exit_never_matches(self):
        assert classify_runner_failure(0, "windows-acl-run: x\n", (self.RULE,)) is None

    def test_signal_death_never_matches(self):
        assert classify_runner_failure(None, "windows-acl-run: x\n", (self.RULE,)) is None

    def test_informational_line_excluded(self):
        """Landlock 的 partial 通知是信息行，不能被当成致命证据。"""
        rule = RunnerFailureRule(
            fatal_signatures=("landlock-run: ",),
            allowed_exit_codes=(125,),
            informational_lines=("landlock-run: partial enforcement (older Landlock ABI)",),
        )
        assert (
            classify_runner_failure(
                125, "landlock-run: partial enforcement (older Landlock ABI)\n", (rule,)
            )
            is None
        )
        assert classify_runner_failure(125, "landlock-run: real failure\n", (rule,)) is not None

    def test_informational_exclusion_is_case_insensitive_and_full_line(self):
        rule = RunnerFailureRule(
            fatal_signatures=("bwrap: ",),
            informational_lines=("bwrap: note",),
        )
        assert classify_runner_failure(1, "BWRAP: NOTE\n", (rule,)) is None
        # 只是包含关系不算信息行，仍然致命
        assert classify_runner_failure(1, "bwrap: note plus more\n", (rule,)) is not None

    def test_blank_signature_ignored(self):
        rule = RunnerFailureRule(fatal_signatures=("", "   "))
        assert classify_runner_failure(1, "anything\n", (rule,)) is None


class TestDenial:
    def test_english_signatures(self):
        sigs = DENIAL_SIGNATURES["windows-acl"]
        assert matches_signature(1, "Access is denied.", sigs)
        assert matches_signature(1, "Access to the path 'x' is denied.", sigs)

    def test_chinese_signatures(self):
        """zh-CN 的 cmd 打的是「拒绝访问。」，只匹配英文会把正常拦截判成普通失败。"""
        sigs = DENIAL_SIGNATURES["windows-acl"]
        assert matches_signature(1, "拒绝访问。", sigs)
        assert matches_signature(1, "对路径“C:\\x”的访问被拒绝。", sigs)

    def test_zero_exit_is_not_denial(self):
        assert not matches_signature(0, "拒绝访问。", ("拒绝访问",))

    def test_signal_death_is_not_denial(self):
        assert not matches_signature(None, "拒绝访问。", ("拒绝访问",))

    def test_runner_failure_outranks_denial(self):
        """命令根本没跑时，stderr 里再多拒绝话术也不能当拦截。"""
        stderr = "windows-acl-run: CreateProcessAsUserW 失败\n拒绝访问。\n"
        assert classify_runner_failure(127, stderr, RUNNER_FAILURE_RULES["windows-acl"]) is not None
        # 两者同时命中时，消费方必须先判 runner 失败（在 bash 工具里已按此顺序）

    def test_windows_rules_are_exit_gated(self):
        rule = RUNNER_FAILURE_RULES["windows-acl"][0]
        assert rule.allowed_exit_codes == (127,)


class TestRunnerSpawnFailure:
    def test_missing_runner_program(self, tmp_path):
        err = FileNotFoundError(2, "not found")
        err.filename = str(tmp_path / "runner.exe")
        assert not is_runner_spawn_failure(err, None, str(tmp_path))

    def test_unusable_workdir_short_circuits(self, tmp_path):
        err = FileNotFoundError(2, "not found")
        err.filename = str(tmp_path / "runner.exe")
        assert not is_runner_spawn_failure(err, str(tmp_path / "runner.exe"), str(tmp_path / "nope"))

    def test_pointing_at_runner_is_runner_failure(self, tmp_path):
        runner = str(tmp_path / "runner.exe")
        err = FileNotFoundError(2, "not found")
        err.filename = runner
        assert is_runner_spawn_failure(err, runner, str(tmp_path))

    def test_pointing_elsewhere_is_not(self, tmp_path):
        err = FileNotFoundError(2, "not found")
        err.filename = str(tmp_path / "other.exe")
        assert not is_runner_spawn_failure(err, str(tmp_path / "runner.exe"), str(tmp_path))

    def test_non_oserror_is_not(self, tmp_path):
        assert not is_runner_spawn_failure(ValueError("x"), "runner", str(tmp_path))

    def test_wrong_errno_is_not(self, tmp_path):
        """ENOENT/EACCES 才是「解析不到 / 没执行权限」，其它 errno 不算。"""
        runner = str(tmp_path / "runner.exe")
        err = OSError(22, "invalid argument")  # EINVAL
        err.filename = runner
        assert not is_runner_spawn_failure(err, runner, str(tmp_path))


# ---------------------------------------------------------------------------
# 按会话模式：事件日志即存储
# ---------------------------------------------------------------------------


class TestSessionMode:
    def test_no_events_returns_default(self, tmp_path, monkeypatch):
        from onemancompany.core.sandbox import policy as sandbox_policy

        monkeypatch.setenv("OMC_SANDBOX_MODE", "read-only")
        assert sandbox_policy.effective_mode(str(tmp_path)) is SandboxMode.READ_ONLY

    def test_last_event_wins(self, tmp_path):
        from onemancompany.core.checkpoint import record_event
        from onemancompany.core.sandbox import policy as sandbox_policy

        record_event(str(tmp_path), sandbox_policy.EVENT_TYPE, content={"mode": "workspace-write"})
        record_event(str(tmp_path), sandbox_policy.EVENT_TYPE, content={"mode": "read-only"})
        assert sandbox_policy.effective_mode(str(tmp_path)) is SandboxMode.READ_ONLY

    def test_set_mode_appends_event(self, tmp_path):
        from onemancompany.core.checkpoint import read_events
        from onemancompany.core.sandbox import policy as sandbox_policy

        assert sandbox_policy.set_mode(str(tmp_path), "read-only", employee_id="00101")
        events = read_events(str(tmp_path), limit=0, event_type=sandbox_policy.EVENT_TYPE)
        assert len(events) == 1
        assert events[0]["payload"]["mode"] == "read-only"
        assert events[0]["employee_id"] == "00101"

    def test_invalid_mode_event_is_skipped(self, tmp_path):
        """历史里存了非法值不能整体报错，要继续往前找。"""
        from onemancompany.core.checkpoint import record_event
        from onemancompany.core.sandbox import policy as sandbox_policy

        record_event(str(tmp_path), sandbox_policy.EVENT_TYPE, content={"mode": "workspace-write"})
        record_event(str(tmp_path), sandbox_policy.EVENT_TYPE, content={"mode": "bogus"})
        assert sandbox_policy.effective_mode(str(tmp_path)) is SandboxMode.WORKSPACE_WRITE

    def test_empty_project_dir_returns_default(self):
        from onemancompany.core.sandbox import policy as sandbox_policy

        assert sandbox_policy.effective_mode(None) in list(SandboxMode)

    def test_resolve_policy_carries_session(self, tmp_path):
        from onemancompany.core.sandbox import policy as sandbox_policy

        resolved = sandbox_policy.resolve_policy(
            str(tmp_path), employee_id="00102"
        )
        assert resolved.session_id.startswith(str(tmp_path))
        assert "00102" in resolved.session_id
        assert resolved.workspace_root == str(tmp_path)


# ---------------------------------------------------------------------------
# SID 派生：必须和 DSH 逐位一致
# ---------------------------------------------------------------------------


class TestWorkspaceSid:
    def test_deterministic(self):
        from onemancompany.core.sandbox.win_acl.workspace_sid import workspace_write_sid

        path = r"F:\jubensha2\game7\omc\OneManCompany"
        assert workspace_write_sid(path) == workspace_write_sid(path)

    def test_shape(self):
        from onemancompany.core.sandbox.win_acl.workspace_sid import workspace_write_sid

        sid = workspace_write_sid(r"F:\x")
        parts = sid.split("-")
        assert parts[:3] == ["S", "1", "4"]
        assert len(parts) == 5
        assert all(1 <= int(p) <= 2**30 - 1 for p in parts[3:])

    def test_different_paths_differ(self):
        from onemancompany.core.sandbox.win_acl.workspace_sid import workspace_write_sid

        assert workspace_write_sid(r"F:\a") != workspace_write_sid(r"F:\b")

    def test_temp_sid_has_extra_subauthority(self):
        """固定第三段做域分隔，保证和工作区 SID 不撞。"""
        from onemancompany.core.sandbox.win_acl.workspace_sid import (
            temp_write_sid,
            workspace_write_sid,
        )

        tmp = temp_write_sid(r"F:\tmp\abc")
        ws = workspace_write_sid(r"F:\tmp\abc")
        assert tmp.count("-") == ws.count("-") + 1
        assert tmp.endswith("-1")
        assert tmp != ws

    def test_temp_sids_differ_per_dir(self):
        from onemancompany.core.sandbox.win_acl.workspace_sid import temp_write_sid

        assert temp_write_sid(r"F:\tmp\a") != temp_write_sid(r"F:\tmp\b")

    def test_canonical_is_idempotent(self, tmp_path):
        from onemancompany.core.sandbox.win_acl.workspace_sid import canonical_workspace

        once = canonical_workspace(str(tmp_path))
        assert canonical_workspace(once) == once
        assert os.path.isabs(once)


# ---------------------------------------------------------------------------
# 升级宽窄
# ---------------------------------------------------------------------------


class TestEscalationRank:
    def test_only_wider_allowed(self):
        from onemancompany.agents.common_tools import _is_strictly_wider

        assert _is_strictly_wider("workspace-write", "read-only")
        assert _is_strictly_wider("danger-full-access", "workspace-write")
        assert _is_strictly_wider("danger-full-access", "read-only")

    def test_same_or_narrower_rejected(self):
        from onemancompany.agents.common_tools import _is_strictly_wider

        assert not _is_strictly_wider("workspace-write", "workspace-write")
        assert not _is_strictly_wider("read-only", "workspace-write")
        assert not _is_strictly_wider("bogus", "read-only")


# ---------------------------------------------------------------------------
# provider 选择：没有后端必须失败关闭
# ---------------------------------------------------------------------------


class TestProviderFailClosed:
    def test_confine_raises_when_no_backend(self, monkeypatch):
        from onemancompany.core.sandbox import local as sandbox_local
        from onemancompany.core.sandbox.contract import SandboxUnavailableError

        provider = sandbox_local.LocalSandboxProvider()
        # 强制「没有后端」的状态
        provider._resolved = True
        provider._backend = None
        with pytest.raises(SandboxUnavailableError):
            provider.confine(["echo", "hi"], SandboxPolicy(SandboxMode.READ_ONLY, os.getcwd()))
