"""关闭工作区：代码/记录全保留，只隐藏对话与项目入口，且可恢复。

这条功能的验收点不是"状态改成 closed"，而是三件容易被写坏的事：
1. 关闭时**不能**删源码目录 / 产品 worktree（archived 会删，关闭绝不能）；
2. 会话只改 meta.phase，messages.yaml 不动；
3. 重新打开后，会话和以前一样能被 list_by_phase 取到。
"""

from __future__ import annotations

import yaml
import pytest
from pathlib import Path

from onemancompany.core import conversation as conv_mod
from onemancompany.core import project_archive as pa


def _write_yaml(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        yaml.dump(data, f, allow_unicode=True, default_flow_style=False)


def _read_yaml(path: Path) -> dict:
    with open(path, encoding="utf-8") as f:
        return yaml.safe_load(f) or {}


@pytest.fixture(autouse=True)
def _isolate(tmp_path, monkeypatch):
    projects = tmp_path / "projects"
    employees = tmp_path / "employees"
    products = tmp_path / "products"
    for d in (projects, employees, products):
        d.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(pa, "PROJECTS_DIR", projects)
    monkeypatch.setattr(conv_mod, "PROJECTS_DIR", projects)
    monkeypatch.setattr(conv_mod, "EMPLOYEES_DIR", employees)
    monkeypatch.setattr(conv_mod, "PRODUCTS_DIR", products)
    pa._project_locks.clear()
    return tmp_path


def _make_project(name: str = "demo", *, status: str = "active") -> str:
    pid = name
    root = pa.PROJECTS_DIR / pid
    iter_dir = root / "iterations" / "iter_001"
    iter_dir.mkdir(parents=True, exist_ok=True)
    (iter_dir / "main.py").write_text("print('hello')\n", encoding="utf-8")
    _write_yaml(
        root / pa.PROJECT_YAML_FILENAME,
        {
            "project_id": pid,
            "name": "Demo 项目",
            "status": status,
            "created_at": "2026-01-01T00:00:00",
            "iterations": ["iter_001"],
        },
    )
    _write_yaml(
        root / "iterations" / "iter_001.yaml",
        {
            "iteration_id": "iter_001",
            "task": "写个 demo",
            "status": "completed",
            "project_dir": str(iter_dir),
        },
    )
    return pid


class TestCloseWorkspace:
    def test_sets_closed_and_records_time(self):
        pid = _make_project()
        out = pa.close_workspace(pid)
        assert out is not None
        doc = pa.load_named_project(pid)
        assert doc["status"] == pa.PROJECT_STATUS_CLOSED
        assert doc.get("closed_at")

    def test_keeps_source_code_and_iteration_data(self):
        pid = _make_project()
        pa.close_workspace(pid)
        code = pa.PROJECTS_DIR / pid / "iterations" / "iter_001" / "main.py"
        assert code.exists(), "关闭工作区绝不能删代码"
        assert (pa.PROJECTS_DIR / pid / "iterations" / "iter_001.yaml").exists()

    def test_does_not_touch_product_worktree(self):
        """archived 会清理 worktree；close 必须完全不调用它。"""
        pid = _make_project()
        import onemancompany.core.project_archive as mod
        original = mod._cleanup_product_worktree
        called = []
        mod._cleanup_product_worktree = lambda *a, **k: called.append(a)
        try:
            pa.close_workspace(pid)
        finally:
            mod._cleanup_product_worktree = original
        assert called == []

    def test_missing_project_returns_none(self):
        assert pa.close_workspace("nope") is None

    def test_list_closed_projects_filters(self):
        _make_project("a")
        b = _make_project("b")
        _make_project("c")
        pa.close_workspace(b)
        closed = pa.list_closed_projects()
        assert [p["project_id"] for p in closed] == [b]
        # 关闭后仍然在完整列表里（数据没丢），只是被前端过滤
        assert len(pa.list_projects()) == 3


class TestReopenWorkspace:
    def test_restores_active_and_clears_timestamps(self, ):
        pid = _make_project()
        pa.close_workspace(pid)
        out = pa.reopen_workspace(pid)
        assert out["status"] == pa.PROJECT_STATUS_ACTIVE
        doc = pa.load_named_project(pid)
        assert "closed_at" not in doc
        assert "archived_at" not in doc

    def test_reopen_archived_project(self):
        """历史归档的也能恢复（worktree 已没了，但项目记录与源码还在）。"""
        pid = _make_project(status="archived")
        doc = pa.load_named_project(pid)
        doc["archived_at"] = "2025-01-01T00:00:00"
        _write_yaml(pa.PROJECTS_DIR / pid / pa.PROJECT_YAML_FILENAME, doc)
        pa.reopen_workspace(pid)
        assert pa.load_named_project(pid)["status"] == pa.PROJECT_STATUS_ACTIVE


class TestReopenConversations:
    def _write_conv(self, conv_id: str, project_id: str, phase: str) -> Path:
        conv_dir = conv_mod.EMPLOYEES_DIR / "00001" / conv_mod.CONVERSATIONS_DIR_NAME / conv_id
        conv_dir.mkdir(parents=True, exist_ok=True)
        conv = conv_mod.Conversation(
            id=conv_id,
            type="project",
            phase=phase,
            employee_id="00001",
            tools_enabled=False,
            project_id=project_id,
            participants=["00001"],
            created_at="2026-01-01T00:00:00Z",
            closed_at="2026-01-02T00:00:00Z" if phase == "closed" else None,
        )
        conv_mod.save_conversation_meta(conv)
        (conv_dir / conv_mod.CONVERSATION_MESSAGES_FILENAME).write_text(
            "- sender: ceo\n  role: ceo\n  text: 别丢我\n  timestamp: t\n",
            encoding="utf-8",
        )
        return conv_dir

    def test_closed_conversation_is_restored(self):
        pid = _make_project()
        conv_dir = self._write_conv("conv-1", f"{pid}/iter_001", "closed")
        service = conv_mod.ConversationService()

        restored = service.reopen_by_project(pid)

        assert restored == 1
        meta = _read_yaml(conv_dir / conv_mod.CONVERSATION_META_FILENAME)
        assert meta["phase"] == "active"
        assert meta["closed_at"] is None
        # 索引要挂回去，否则下一次 list_by_phase 还是看不到
        assert "conv-1" in service._index
        assert [c.id for c in service.list_by_phase(type="project")] == ["conv-1"]

    def test_messages_untouched(self):
        pid = _make_project()
        conv_dir = self._write_conv("conv-2", f"{pid}/iter_001", "closed")
        before = (conv_dir / conv_mod.CONVERSATION_MESSAGES_FILENAME).read_text(encoding="utf-8")
        conv_mod.ConversationService().reopen_by_project(pid)
        after = (conv_dir / conv_mod.CONVERSATION_MESSAGES_FILENAME).read_text(encoding="utf-8")
        assert before == after

    def test_other_projects_not_touched(self):
        pid = _make_project()
        _make_project("other")
        self._write_conv("conv-3", f"{pid}/iter_001", "closed")
        self._write_conv("conv-4", "other/iter_001", "closed")
        restored = conv_mod.ConversationService().reopen_by_project(pid)
        assert restored == 1

    def test_no_conversations_returns_zero(self):
        pid = _make_project()
        assert conv_mod.ConversationService().reopen_by_project(pid) == 0
