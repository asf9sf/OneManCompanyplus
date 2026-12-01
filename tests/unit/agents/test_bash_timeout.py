"""common_tools.bash 的超时终止：必须连孙进程一起干掉，不能只杀 shell。"""

from __future__ import annotations

import os
import subprocess
import sys
import time

import pytest

from onemancompany.agents import common_tools as ct


def _sleeper(seconds: int) -> str:
    return f'"{sys.executable}" -c "import time; time.sleep({seconds})"'


class TestRunShellSync:
    def test_normal_command(self, tmp_path):
        rc, out, err = ct._run_shell_sync("echo hello", str(tmp_path), 30)
        assert rc == 0
        assert b"hello" in out

    def test_nonzero_exit_kept(self, tmp_path):
        rc, _out, _err = ct._run_shell_sync(f'"{sys.executable}" -c "import sys; sys.exit(3)"', str(tmp_path), 30)
        assert rc == 3

    def test_stderr_captured(self, tmp_path):
        cmd = f'"{sys.executable}" -c "import sys; sys.stderr.write(chr(98)+chr(97)+chr(100))"'
        _rc, _out, err = ct._run_shell_sync(cmd, str(tmp_path), 30)
        assert err.strip() == b"bad"

    def test_timeout_kills_and_returns_fast(self, tmp_path):
        """10 秒的活，超时给 1 秒：必须 1 秒多就抛，而不是等它跑完。"""
        started = time.monotonic()
        with pytest.raises(subprocess.TimeoutExpired):
            ct._run_shell_sync(_sleeper(10), str(tmp_path), 1)
        elapsed = time.monotonic() - started
        assert elapsed < 8, f"超时没生效，实际等了 {elapsed:.1f}s"

    def test_timeout_does_not_leave_orphan_writing_pipe(self, tmp_path):
        """孙进程一旦逃逸就会一直占着管道 —— 这次要连它一起死。"""
        marker = tmp_path / "orphan.txt"
        helper = tmp_path / "spawn.py"
        helper.write_text(
            "import subprocess, sys, time\n"
            "grandchild = (\n"
            "    'import time\\n'\n"
            f"    'time.sleep(6)\\n'\n"
            f"    'open(r\"{marker}\", \"w\").write(\"alive\")\\n'\n"
            ")\n"
            "subprocess.Popen([sys.executable, '-c', grandchild])\n"
            "time.sleep(9)\n",
            encoding="utf-8",
        )

        started = time.monotonic()
        with pytest.raises(subprocess.TimeoutExpired):
            ct._run_shell_sync(f'"{sys.executable}" "{helper}"', str(tmp_path), 1)
        assert time.monotonic() - started < 8

        # 孙进程本该 6 秒后写标记；整棵树被杀就永远不会有
        time.sleep(7)
        assert not marker.exists(), "孙进程还活着，超时只杀了 shell"


class TestKillProcessTree:
    def test_zero_pid_is_noop(self):
        ct._kill_process_tree(0)

    def test_dead_pid_tolerated(self):
        # 一个几乎不可能存在的 PID：不该抛出去
        ct._kill_process_tree(999_999_998)


class TestBashTool:
    async def test_timeout_reports_error(self, tmp_path, monkeypatch):
        def _boom(*_a, **_k):
            raise subprocess.TimeoutExpired("cmd", 1)

        monkeypatch.setattr(ct, "_run_shell_sync", _boom)
        monkeypatch.setattr(ct, "_is_allowed_path", lambda p: True)
        monkeypatch.setattr(ct, "_current_workdir", lambda: str(tmp_path))

        result = await ct.bash.ainvoke({"command": "sleep 1", "timeout_seconds": 1})

        assert result["status"] == "error"
        assert "timed out" in str(result).lower()

    async def test_out_of_fence_cwd_rejected(self, monkeypatch):
        monkeypatch.setattr(ct, "_is_allowed_path", lambda p: False)
        result = await ct.bash.ainvoke({"command": "echo hi", "cwd": "C:/Windows"})
        assert result["status"] == "error"

    async def test_timeout_is_clamped(self, tmp_path, monkeypatch):
        seen = {}

        def _capture(command, cwd, timeout_seconds):
            seen["timeout"] = timeout_seconds
            return 0, b"", b""

        monkeypatch.setattr(ct, "_run_shell_sync", _capture)
        monkeypatch.setattr(ct, "_is_allowed_path", lambda p: True)
        monkeypatch.setattr(ct, "_current_workdir", lambda: str(tmp_path))

        await ct.bash.ainvoke({"command": "echo hi", "timeout_seconds": 99999})
        assert seen["timeout"] == 600
