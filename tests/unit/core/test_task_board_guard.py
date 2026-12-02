"""任务板的并发安全与规模护栏。

对应 DSH ``dsh-agent-team`` 的三道防线：

1. 版本号 CAS —— 过期写入必须被拒，不能静默覆盖别人的决定；
2. 节点上限 —— 自我增殖的硬止损，满了就报错，绝不复用 id；
3. 写域重叠 —— 只报警不阻止，因为静态声明挡不住 bash。

这三条都不是"防手滑"，是防**已经发生过的事故**：holding 任务自己挂自己、
刚解雇的员工又冒出新任务、两个员工同时改同一批文件互相覆盖。
"""

from __future__ import annotations

import pytest

from onemancompany.core.task_lifecycle import TaskPhase
from onemancompany.core.task_tree import (
    DEFAULT_MAX_NODES,
    StaleRevision,
    TaskBoardFull,
    TaskTree,
    _normalize_scope,
    _scopes_overlap,
)


@pytest.fixture
def tree() -> TaskTree:
    t = TaskTree("proj")
    t.create_root("e1", "根任务")
    return t


# ---------------------------------------------------------------------------
# 版本号
# ---------------------------------------------------------------------------


class TestRevision:
    def test_new_node_starts_at_zero(self, tree):
        assert tree.all_nodes()[0].revision == 0

    def test_update_bumps_revision(self, tree):
        root = tree.all_nodes()[0]
        tree.update_node(root.id, status=TaskPhase.PROCESSING.value)
        assert root.revision == 1

    def test_stale_write_is_rejected(self, tree):
        root = tree.all_nodes()[0]
        tree.update_node(root.id, status=TaskPhase.PROCESSING.value)

        with pytest.raises(StaleRevision) as info:
            tree.update_node(root.id, expected_revision=0, status=TaskPhase.COMPLETED.value)

        assert info.value.expected == 0
        assert info.value.actual == 1
        # 旧状态必须原封不动
        assert root.status == TaskPhase.PROCESSING.value

    def test_matching_revision_is_accepted(self, tree):
        root = tree.all_nodes()[0]
        tree.update_node(root.id, status=TaskPhase.PROCESSING.value)
        tree.update_node(root.id, expected_revision=1, status=TaskPhase.COMPLETED.value)
        assert root.status == TaskPhase.COMPLETED.value
        assert root.revision == 2

    def test_without_expectation_it_still_bumps(self, tree):
        """不传 expected_revision 是不设防的写入，但仍然要让版本前进，
        否则别的持有旧版本的写入者会误以为没人动过。"""
        root = tree.all_nodes()[0]
        tree.update_node(root.id, result="x")
        tree.update_node(root.id, result="y")
        assert root.revision == 2

    @pytest.mark.parametrize("field", ["id", "parent_id", "children_ids", "revision", "project_id"])
    def test_structural_fields_are_frozen(self, tree, field):
        root = tree.all_nodes()[0]
        with pytest.raises(AttributeError):
            tree.update_node(root.id, **{field: "hacked"})

    def test_unknown_field_is_rejected(self, tree):
        root = tree.all_nodes()[0]
        with pytest.raises(AttributeError):
            tree.update_node(root.id, no_such_field=1)

    def test_missing_node_raises(self, tree):
        with pytest.raises(KeyError):
            tree.update_node("nope", status="x")


# ---------------------------------------------------------------------------
# 规模上限
# ---------------------------------------------------------------------------


class TestNodeLimit:
    def test_add_child_fails_when_full(self):
        t = TaskTree("p")
        t.max_nodes = 3
        root = t.create_root("e1", "r")
        t.add_child(root.id, "e1", "a", [])
        t.add_child(root.id, "e1", "b", [])
        with pytest.raises(TaskBoardFull) as info:
            t.add_child(root.id, "e1", "c", [])
        assert info.value.limit == 3
        assert info.value.current == 3

    def test_root_creation_is_guarded_too(self):
        t = TaskTree("p")
        t.max_nodes = 1
        t.create_root("e1", "r")
        with pytest.raises(TaskBoardFull):
            t.create_root("e1", "又来了")

    def test_limit_does_not_reuse_ids(self):
        """满了要报错，不能拿旧 id 顶上——历史上指过的东西会指错。"""
        t = TaskTree("p")
        t.max_nodes = 2
        root = t.create_root("e1", "r")
        t.add_child(root.id, "e1", "a", [])
        before = {n.id for n in t.all_nodes()}
        with pytest.raises(TaskBoardFull):
            t.add_child(root.id, "e1", "b", [])
        assert {n.id for n in t.all_nodes()} == before

    def test_default_is_bounded(self):
        assert DEFAULT_MAX_NODES > 0
        assert TaskTree("p").max_nodes == DEFAULT_MAX_NODES


# ---------------------------------------------------------------------------
# 写域
# ---------------------------------------------------------------------------


class TestWriteScopes:
    def test_normalization(self):
        assert _normalize_scope("Src\\App.tsx") == "src/app.tsx"
        assert _normalize_scope("./src//a.py") == "src/a.py"
        assert _normalize_scope("src/x/../a.py") == "src/a.py"
        assert _normalize_scope("") == ""

    def test_directory_contains_file(self):
        assert _scopes_overlap("src/components", "src/components/Button.tsx")

    def test_siblings_do_not_overlap(self):
        assert not _scopes_overlap("src/a", "src/b")

    def test_prefix_must_be_a_path_segment(self):
        """``src/app`` 和 ``src/application`` 是两回事，不能按字符串前缀糊上去。"""
        assert not _scopes_overlap("src/app", "src/application")

    def test_detects_busy_nodes(self, tree):
        root = tree.all_nodes()[0]
        a = tree.add_child(root.id, "e1", "改前端", [], write_scopes=["src/"])
        b = tree.add_child(root.id, "e1", "改后端", [], write_scopes=["server/"])

        hits = tree.find_write_scope_overlaps(["src/App.tsx"], exclude_node_id=b.id)
        assert [h[0] for h in hits] == [a.id]

    def test_completed_nodes_are_ignored(self, tree):
        root = tree.all_nodes()[0]
        a = tree.add_child(root.id, "e1", "旧活", [], write_scopes=["src/"])
        tree.update_node(a.id, status=TaskPhase.COMPLETED.value)
        assert tree.find_write_scope_overlaps(["src/x.py"]) == []

    def test_overlap_is_a_warning_not_a_block(self, tree):
        """冲突不该阻止建任务——静态写域挡不住 bash 和代码生成器。"""
        root = tree.all_nodes()[0]
        tree.add_child(root.id, "e1", "a", [], write_scopes=["src/"])
        # 不抛异常即通过
        tree.add_child(root.id, "e1", "b", [], write_scopes=["src/"])

    def test_empty_scope_is_noop(self, tree):
        assert tree.find_write_scope_overlaps([]) == []
        assert tree.find_write_scope_overlaps(["   "]) == []


# ---------------------------------------------------------------------------
# 持久化兼容
# ---------------------------------------------------------------------------


class TestPersistence:
    def test_new_fields_round_trip(self, tree, tmp_path):
        root = tree.all_nodes()[0]
        child = tree.add_child(root.id, "e1", "活", [], write_scopes=["src/a.py"])
        tree.update_node(child.id, status=TaskPhase.PROCESSING.value)

        path = tmp_path / "task_tree.yaml"
        tree.save(path)
        loaded = TaskTree.load(path, project_id="proj")

        node = loaded.get_node(child.id)
        assert node is not None
        assert node.revision == 1
        assert node.write_scopes == ["src/a.py"]

    def test_legacy_yaml_without_new_fields_loads(self, tree, tmp_path):
        """老项目的 task_tree.yaml 没有 revision / write_scopes，必须照样能读。

        做法是造一份真格式的树，再把新字段从 yaml 里抹掉——比手写结构可靠，
        因为它天然跟随 ``save()`` 的实际输出。
        """
        import yaml

        path = tmp_path / "task_tree.yaml"
        tree.save(path)

        raw = yaml.safe_load(path.read_text(encoding="utf-8"))
        nodes = raw.get("nodes")
        entries = nodes.values() if isinstance(nodes, dict) else nodes
        for entry in entries:
            entry.pop("revision", None)
            entry.pop("write_scopes", None)
        path.write_text(yaml.safe_dump(raw, allow_unicode=True), encoding="utf-8")

        loaded = TaskTree.load(path, project_id="proj")
        node = loaded.all_nodes()[0]
        assert node.revision == 0
        assert node.write_scopes == []
