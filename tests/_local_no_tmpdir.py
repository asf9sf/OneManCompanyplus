"""本地测试插件：提供不自动清理的 tmp_path。

背景：本机安全策略会拦截 pytest 对临时目录的批量删除（>50 文件）。
CI（Linux）不受影响，所以这个插件只在本地用 ``-p`` 显式加载：

    pytest tests/unit/core/ -p no:tmpdir -p tests._local_no_tmpdir

配合 ``-p no:tmpdir`` 使用：禁用 pytest 的临时目录插件（不清理），
由本插件提供 tmp_path / tmp_path_factory 等价物，目录落在 F 盘项目内。
"""

from __future__ import annotations

import os
import uuid
from pathlib import Path

import pytest

_ROOT = Path(os.environ.get("OMC_TEST_TMP", "F:/jubensha2/game7/omc/_pytest_tmp"))


def _new_dir(prefix: str = "t") -> Path:
    d = _ROOT / f"{prefix}_{uuid.uuid4().hex[:12]}"
    d.mkdir(parents=True, exist_ok=True)
    return d


@pytest.fixture
def tmp_path() -> Path:
    return _new_dir("tmp")


@pytest.fixture(scope="session")
def tmp_path_factory():
    class _Factory:
        def mktemp(self, basename: str = "f", numbered: bool = True) -> Path:  # noqa: ARG002
            return _new_dir(basename)

        def getbasetemp(self) -> Path:
            return _ROOT

    return _Factory()
