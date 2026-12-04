# 性能：为什么"打开一人公司很慢 / API 加载不出来"

一次实测定位到四个独立问题，全部只做"读优化"，**没有删除任何数据或功能**。

## 结论先行

| 症状 | 实测 | 修复后 |
|---|---|---|
| 首页 | 25s（冷）/ 6s（热） | 0.007s |
| `/api/projects/named` | 2.18s | 0.005s |
| `/api/projects/closed` | 2.19s | 0.005s |
| `/api/bootstrap` | 2.22s | 0.01s（冷启动首次 0.5s） |
| `/api/ceo/sessions` | 0.70s | 0.55s |
| 服务启动到可用 | ~38s（且反复自重启） | 12s |
| 前端 G6 依赖 | `unpkg.com` 外网 CDN | 本地 8ms |

## 问题 1：项目列表每次全量扫盘 + 每个项目 spawn 一个 rg

`list_projects()` 对每个项目：

1. 读 `project.yaml`
2. 对**每个 iteration** 再读一次 yaml（只为累加 cost）
3. 调 `_safe_file_count()` → `subprocess.run(["rg", "--files"])` 数文件

Windows 上没装 ripgrep，`subprocess.run` 每次抛 `FileNotFoundError`（约 90ms 的进程创建开销），19 个项目就是 1.7s 纯浪费。

**修复**（`core/project_archive.py`）：

- ripgrep 可用性全局探测一次，失败后不再尝试
- 文件数按项目目录 mtime 缓存，目录没动就直接用上次的数字
- `list_projects()` 加 3 秒 TTL 缓存，返回副本；写操作（`_save_iteration` / `close_workspace` / `reopen_workspace` / `archive_project` / `create_named_project`）主动 `invalidate_project_list_cache()`
- 加单飞锁：前端同时打 bootstrap / named / closed 三个接口时只扫一次盘

## 问题 2：同步扫盘跑在 async 路由里，卡死整个事件循环

`/api/projects/named` 和 `/api/projects/closed` 都是 `async def`，里面直接调同步的 `list_projects()`。
扫描 2 秒期间事件循环完全停摆——**连 404 都要排队 3.5 秒**，表现就是"所有 API 一起加载不出来"。

**修复**：两个路由改成 `await run_in_threadpool(...)`，扫盘在线程池里跑。

## 问题 3：code-watcher 改一个 .py 就 `os.execv` 自杀

日志里 15:09 / 15:16 / 15:17 / 15:18 / 15:20 连续五次 `Graceful restart: os.execv`。
每次重启要重新跑完整 startup（十几秒），期间服务不可用；在这个环境里 execv 之后进程经常接不上，直接死掉。

**修复**：

- 新增环境变量 `OMC_AUTO_RELOAD`（`core/config.py`）
- `main.py` 的 code-watcher 在 `OMC_AUTO_RELOAD=0` 时只发"有更新"事件，不再重启
- `.onemancompany/.env` 设 `OMC_AUTO_RELOAD=0`；改完后端代码需手动重启

前端文件变化仍会通知浏览器刷新（不受影响）。

## 问题 4：前端从 unpkg 同步加载 G6

```html
<script src="https://unpkg.com/@antv/g6@4.8.24/dist/g6.min.js"></script>
```

这是同步脚本，排在它后面的所有脚本都得等它。国内网络下 unpkg 很慢甚至超时 → 整个页面白屏。

**修复**：下载到 `frontend/vendor/g6.min.js`（1.86MB，UMD，`window.G6` 不变），本地引用。

## 问题 5：启动阶段串行读 150 个 SKILL.md

`load_hooks_from_skills` 对 25 个员工逐个读全部技能的 SKILL.md，串行 4.3 秒。

**修复**：`ThreadPoolExecutor(max_workers=8)` 并行加载（注册表按 `(employee_id, event)` 分 key，员工之间互不干扰），4.31s → 0.10s。
顺带把"技能声明了 trigger 但没有脚本"的 WARNING 降成 debug——那本来就是正常情况，原来每次启动刷几十条同步写盘的日志。

## 没有做的事

- 没有动任何项目数据、会话文件、技能目录
- `list_projects()` 语义不变（返回字段一致，只是加了缓存和副本）
- 没改 uvicorn / 没加 worker 进程（单进程 + 线程池够用，多 worker 会让内存状态分裂）
