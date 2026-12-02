"""产物采集的优先级：导入一个大仓库时，先读"说明/依赖/入口"，不要按路径扫。

回归点：老实现按 rglob 排序取前 N 个，在大仓库里往往整段落在同一个子目录，
架构图只能看到冰山一角。
"""

from __future__ import annotations

import pytest

from onemancompany.core.flow_graph import collect_artifacts


@pytest.fixture(scope="module")
def repo(tmp_path_factory):
    root = tmp_path_factory.mktemp("repo")
    files = {
        "README.md": "# Demo\n一个演示项目",
        "package.json": '{"name": "demo"}',
        "src/main.py": "def main():\n    pass\n",
        "src/util.py": "def helper():\n    pass\n",
        "tests/test_main.py": "def test_x():\n    pass\n",
        "node_modules/lib/index.js": "module.exports = 1",
        "package-lock.json": "{}",
        "assets/logo.png": "binary",
    }
    for rel, text in files.items():
        p = root / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(text, encoding="utf-8")
    return root


def test_readme_and_manifest_come_first(repo):
    artifacts = collect_artifacts(repo)
    paths = [a["path"] for a in artifacts]
    assert paths[0] == "README.md"
    assert paths[1] == "package.json"


def test_entry_file_before_generic_source(repo):
    paths = [a["path"] for a in collect_artifacts(repo)]
    assert paths.index("src/main.py") < paths.index("src/util.py")


def test_noise_is_excluded(repo):
    paths = [a["path"] for a in collect_artifacts(repo)]
    assert not any(p.startswith("node_modules/") for p in paths)
    assert "package-lock.json" not in paths
    assert not any(p.endswith(".png") for p in paths)


def test_test_files_lowest_priority(repo):
    paths = [a["path"] for a in collect_artifacts(repo)]
    assert paths.index("tests/test_main.py") > paths.index("src/util.py")


def test_total_budget_is_enforced(repo):
    artifacts = collect_artifacts(repo, max_total_chars=40)
    assert sum(len(a["content"]) for a in artifacts) >= 40
    # 预算只用来停止继续读，不会把已经读到的内容截掉
    assert len(artifacts) <= 3
