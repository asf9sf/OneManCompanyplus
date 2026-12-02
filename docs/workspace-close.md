# 关闭工作区（close workspace）

> 目标：给「删除项目」之外一个**安全且可逆**的中间动作。
> 用户语义：代码留着，这里的对话先收起来，左上角项目区里也看不到了。

## 和另外两个动作的区别

| 动作 | 代码 | 会话 | 项目入口 | 可逆 |
|---|---|---|---|---|
| **关闭工作区**（新） | 不动 | 标 closed，可恢复 | 从列表/项目区移除 | ✅ 随时重新打开 |
| 删除项目（原有） | 导入的项目不动源码；项目目录 rmtree | 删 | 删 | ❌ |
| 归档 archive（原有，内部） | **会清理产品 worktree** | close | 移出列表 | 半可逆（worktree 已删） |

关键取舍：`archive_project()` 为了产品场景会调 `_cleanup_product_worktree()`，
对一个「导入工作区」的项目来说等于把代码弄丢。`close_workspace()` **一行清理都不做**。

## 后端

### 状态

`project.yaml` 增加第三个项目级状态：

```yaml
status: closed        # active | archived | closed
closed_at: 2026-12-02T21:30:00
```

`active` / `archived` 的语义不变；`closed` 只表示「收起来了」。
`reopen_workspace()` 会把状态改回 `active` 并删掉 `closed_at` / `archived_at`。

### 接口

| 方法 | 路径 | 作用 |
|---|---|---|
| POST | `/api/projects/{id}/close` | 停任务 → 标 closed → 关会话（只改 meta） |
| POST | `/api/projects/{id}/reopen` | 标 active → 从磁盘恢复会话 |
| GET | `/api/projects/closed` | 已关闭 / 已归档列表，供恢复面板用 |

关闭时**先** `employee_manager.abort_project()` 再改状态：否则界面没了，
agent 还在往这个目录写文件。

### 会话为什么能恢复

`ConversationService.close()` 会把会话从内存索引里摘掉，并把 `phase` 写成 `closed`；
`messages.yaml` 一个字节都不动。`reopen_by_project()` 的做法是**重新扫磁盘**：

```python
for root in (PROJECTS_DIR, EMPLOYEES_DIR, PRODUCTS_DIR):
    for parent in root.iterdir():
        for conv_dir in (parent / "conversations").iterdir():
            conv = load_conversation_meta(...)
            if conv.project_id.split("/")[0] == project_id:
                conv.phase = "active"; conv.closed_at = None
                save_conversation_meta(conv); index[conv.id] = conv_dir
```

三个根都要扫，因为项目会话按 `employee_id` 落在员工目录下（见 `resolve_conv_dir`），
**并不**在项目目录里——只扫项目目录会恢复 0 个。

### 哪些地方会因此看不到它

- `GET /api/ceo/sessions`（左上角项目区）：跳过 `archived` / `closed`
- `GET /api/products/panel`（左上角产品/项目面板）：跳过 `closed`
- `GET /api/project-queue`、`GET /api/task-queue`：跳过 `closed`
- `task_persistence._CLOSED_PROJECT_STATUSES` 加入 `closed` → 重启不会把它的任务自动补跑

## 前端

- 项目详情弹窗：`🔒 关闭工作区` 按钮（危险按钮仍是删除），确认文案明确写
  「代码、产物、任务记录、对话历史全部保留」
- 左侧「项目」区下方多一个 **已关闭 (N)** 折叠区，默认收起；点条目即恢复
- 项目墙：已关闭的项目从主列表移到底部抽屉，抽屉里每条有「重新打开」
- 关闭的正好是当前打开的项目时，清掉选中态并回到 EA 对话，避免工作区指向一个已隐藏的项目

## 测试

`tests/unit/core/test_close_workspace.py`（11 例）：

- 关闭不改源码、不动 iteration 数据、**不调用** `_cleanup_product_worktree`
- 关闭后仍在完整项目列表里（数据没丢），只在 `list_closed_projects()` 里被标记
- 重新打开会清掉 `closed_at` / `archived_at`
- 会话恢复：phase 回到 active、重新进索引、`messages.yaml` 不变、不影响别的项目
