"""写路径围栏单测：写操作不能写 C 盘，也不能用 .. 越界。

读操作保持原有语义（可读用户给的外部 PDF），避免误伤既有功能。
全部只读/纯函数验证，不创建 C 盘文件、不执行危险命令。
"""
from __future__ import annotations

import asyncio
from pathlib import Path

import pytest

from onemancompany.agents import common_tools as ct
from onemancompany.core.config import COMPANY_DIR, DATA_ROOT, PROJECTS_DIR, SOURCE_ROOT


def test_allowed_roots_are_the_omc_directories():
    """Fence roots must be exactly the OMC data/source dirs on any platform.

    The original test asserted an "F:" drive letter, which only holds for the
    Windows deployment and fails on the Linux CI runner. What actually matters
    for security is that the allow-list contains ONLY the OMC directories, so
    arbitrary paths (temp dirs, user home, system dirs) stay outside the fence.
    """
    roots = ct._allowed_path_roots()
    assert DATA_ROOT.resolve() in roots
    assert SOURCE_ROOT.resolve() in roots
    assert len(roots) == 2, roots


@pytest.mark.skipif(not Path("C:/Windows").exists(), reason="非 Windows 环境")
def test_write_to_c_drive_rejected():
    assert ct._resolve_writable_path("C:/Windows/test.txt", "001") is None
    assert ct._is_allowed_path("C:/Windows/test.txt") is False


def test_write_parent_traversal_rejected():
    assert ct._resolve_writable_path("../../../../Windows/test.txt", "001") is None


def test_write_project_workspace_absolute_path_allowed():
    target = PROJECTS_DIR / "demo" / "iterations" / "iter_001" / "index.html"
    resolved = ct._resolve_writable_path(str(target), "001")
    assert resolved is not None
    assert str(resolved).replace("\\", "/").startswith(
        str(COMPANY_DIR.resolve()).replace("\\", "/")
    )


def test_write_src_absolute_path_still_requires_permission(monkeypatch):
    src_file = SOURCE_ROOT / "src" / "onemancompany" / "core" / "memory.py"
    monkeypatch.setattr(ct, "load_employee", lambda _eid: {})
    assert ct._resolve_writable_path(str(src_file), "001") is None

    monkeypatch.setattr(
        ct, "load_employee",
        lambda _eid: {"permissions": ["backend_code_maintenance"]},
    )
    assert ct._resolve_writable_path(str(src_file), "001") is not None


@pytest.mark.skipif(not Path("C:/Windows").exists(), reason="非 Windows 环境")
def test_read_absolute_path_outside_fence_still_allowed():
    """读不设围栏：用户给的外部文件（如 C 盘下载的论文 PDF）仍可读。"""
    assert ct._is_allowed_path("C:/Windows/win.ini") is False
    assert ct._resolve_employee_path("C:/Windows/win.ini", "001") is not None


@pytest.mark.skipif(not Path("C:/Windows").exists(), reason="非 Windows 环境")
def test_bash_cwd_outside_fence_rejected():
    result = asyncio.run(
        ct.bash.coroutine(command="echo should-not-run", cwd="C:/Windows")
    )
    assert result.get("status") != "ok"
    assert "越界" in str(result), result
