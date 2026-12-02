# 进程沙盒（Process Sandbox）

约束员工 agent 跑 `bash` 时**能写哪里**。不装 Docker，不建虚拟机，用的是 Windows
内核自带的访问控制。

设计直接对照 DeepSeek Harness（DSH，MIT 许可）的沙盒子系统翻写。所有设计决策、
以及每个 Windows 坑为什么这么填，都在下面的注释和代码注释里。

---

## 为什么不用容器

容器要装 Docker、要起守护进程、要维护镜像，而且它替换的是**整个执行环境**
（文件系统、进程、网络一起换掉）。员工 agent 的真实需求只有一个：

> 别让它在我的机器上乱写文件。

这件事 Windows 内核本来就能做，只要把子进程的令牌削一刀。

反过来，容器方案还有个隐性代价：容器里的 `bash` 写的是容器文件系统，而 OMC 的
`read` / `write` / `edit` 工具写的是宿主机文件系统。两边一旦不一致，agent 就会
「用 bash 改了文件、用 read 却读不到」，这种割裂比不安全更难查。

DSH 的源码注释把这层意思写得很直白：

> 容器、microVM 和远程执行不是这个 seam 的后端——它们以环境一致的组替换整个
> 能力 seam，因为一个 bash 在容器中运行而 fs 工具写主机的 agent 生活在两个
> 割裂的世界中。

---

## 分层

| 文件 | 职责 | DSH 对应 |
|---|---|---|
| `core/sandbox/contract.py` | 词汇与约定，不依赖任何后端 | `@deepseek-ai/dsh-sandbox` |
| `core/sandbox/diagnostics.py` | 拒绝 vs runner 失败 | `sandbox/src/diagnostics.ts` |
| `core/sandbox/policy.py` | 按会话模式，事件流即存储 | `dsh-sandbox-policy` |
| `core/sandbox/local.py` | 平台后端链，fail-closed | `@deepseek-ai/dsh-sandbox-local` |
| `core/sandbox/win_acl/` | Windows 受限令牌后端 | `dsh-sandbox-windows-acl` |
| `agents/common_tools.py::bash` | **唯一消费方** | `dsh-bash-sandbox` |

消费方只做三件事：拿策略 → `confine()` 换 argv → spawn。它不知道底层是 bwrap
还是受限令牌。换后端不影响它。

### 契约

```python
confine(argv, policy) -> ConfinedArgv(
    argv,                # 拿这个去 spawn，不是调用方自己的 argv
    enforcement,         # full | partial
    denial_signatures,   # 该后端拒绝时 stderr 上的方言
    runner_failure_rules # runner 自己挂掉的证据规则
)
```

`argv` 是**精确参数数组**，不是 shell 字符串。shell 形态的调用方传
`["cmd", "/c", command]` 或 `["bash", "-c", command]`。

**失败关闭**：没有可用后端就抛 `SandboxUnavailableError`，绝不静默放行。
DSH 原话是 `silent unconfined passthrough is forbidden`。

**策略随调用携带**，不固定在 provider 上——两个并发调用可以一个只读一个可写，
升级重试本身也是一次带更宽策略的新调用。

---

## 三档模式

| 模式 | 语义 |
|---|---|
| `read-only` | 只能写 `/dev/null` 这类必需接收器 |
| `workspace-write` | 另外允许写工作区根 + 后端承诺的临时区 |
| `danger-full-access` | 绕过约束，消费方直接原始 spawn |

**只约束文件系统效果**。网络、进程可见性、syscall、设备、凭据都不在词汇表里。
这是边界，也是它做不了的事——别指望它挡住 `curl`。

默认 `workspace-write`。选它不是偷懒：员工天天要写项目文件，默认只读等于让产品
不可用，最后一定有人整体放开成 full-access，那才是真把沙箱变成摆设。

---

## Windows 后端怎么工作

一句话：把调用方令牌复制成 `WRITE_RESTRICTED` 受限令牌，restricting SID 里带
「工作区能力」和「私有临时目录能力」。Windows 只在**正常访问检查**和
**restricting SID 交集检查**都通过时才授予写——于是这两个 SID 就是全系统范围内
唯一的两条写白名单。

### 授权是两个动作，缺一个就只剩样子

每次授权在**一次** `SetNamedSecurityInfoW` 里同时做三件事：

1. 给 capability SID 授 `GRANT_MASK`（Write + Delete）
2. **向 Everyone 拒绝 `FILE_DELETE_CHILD`**，只继承到容器
3. **给目录打 Low 完整性标签**，令牌同步降到 Low

为什么 2 不能省：Windows 会依据**父目录**的 `FILE_DELETE_CHILD` 批准删除，而这项
权限**不需要任何 restricting SID 副署**。少了它，受限进程能删掉授权根之外的
文件，包括另一个授权根里的。

为什么 3 不能省：只降令牌不打标签，连自己的工作区都写不进去；只打标签不降令牌，
标签毫无作用。

### 五个坑（每一个都会让「看似加了沙箱」实际什么都没加）

1. **伪句柄不可用**——`GetCurrentProcess()` 不能直接喂给令牌 API，要用真实 pid
   重新 `OpenProcess`。
2. **保活组不能删**——限制列表必须留「登录 SID + Everyone」。删了之后早期 DLL
   初始化以 `0xC0000142` 直接死，CNG 也会挂（pwsh 报 `0xE0434352`）。
3. **默认 DACL 要补**——受限令牌原样继承用户的 default DACL，而那份 DACL 里
   没有任何 restricting SID。新建匿名管道（子进程 stdio）时自己的 pass-2 检查
   就失败，表现为 spawn EPERM，所有带管道的孙进程全挂。
4. **不能加 Authenticated Users**——WMI 命名空间安全检查会失败（`0x80041003`），
   CIM 完全不可用；而且 `C:\` 根上 AU 的固有 ACE 会让目录创建逃逸出去。
5. **不能加 INTERACTIVE / LOCAL**——`C:\Users\Public` 树对 INTERACTIVE 授了写，
   留着它就是一条现成的逃逸路径。

### 两个内存坑（实现时才踩到）

- **`LocalFree` 只能释放 `LocalAlloc` 内存**。用 `create_string_buffer` 分配再
  cast 成 `PSID`，最后交给 `LocalFree`，会直接把进程堆写坏，退出码
  `0xC0000374`（STATUS_HEAP_CORRUPTION）——命令明明跑对了，退出码却是崩溃码。
- **不要跨函数返回 Python buffer 的地址**，函数一返回就可能被 GC，指针悬空。

所以所有 SID 统一走 `ConvertStringSidToSidW` 或 `LocalAlloc`，生命周期由
`RestrictedToken.close()` 统一管。

### 不需要管理员

`CreateProcessAsUserW` 通常要 `SE_ASSIGNPRIMARYTOKEN` 特权，普通用户没有。但
**当令牌是调用方自己主令牌的受限副本时，这个特权是豁免的**。这是整个方案能在
普通用户下工作的关键，也是不需要建沙箱账户的原因。

改 SACL 打 Low 标签也不需要管理员——只要目录是自己建的（完全控制），
owner 天然有 `WRITE_DAC` 和 `WRITE_OWNER`。

---

## 两类失败必须分开

| | 含义 | 消费方处理 |
|---|---|---|
| **runner 失败** | runner 自己挂了，命令**根本没跑** | 报 `SANDBOX_UNAVAILABLE`，这是基础设施故障 |
| **拒绝** | 约束生效，正常挡住了 | 返回 `sandbox.denied=true` + 升级提示 |

判定顺序**必须是 runner 失败在前**：runner 挂了意味着命令没跑，此时 stderr 里
再多「拒绝访问」也毫无意义。

搞混的后果是双向的：把拒绝当故障会让人去「修」一个正常的沙箱；把故障当拒绝会让
模型以为自己越权了，于是放弃一个本该能做的操作。

### 中文方言

`denial_signatures` 是**跟系统语言走**的。这台机器是 zh-CN，cmd 打的是
「拒绝访问。」——只匹配英文的话，每一次正常拦截都会被判成「普通命令失败」，
模型于是以为是自己命令写错了，而不会去申请提升权限。

所以 `windows-acl` 的签名同时含中英文。

---

## 升级：拒绝后一次经批准的更宽重试

`bash` 工具带两个字段：

```
sandbox_permissions: "workspace-write" | "danger-full-access"
justification:      为什么要更宽
```

规则：

- 必须**严格更宽**（`read-only < workspace-write < danger-full-access`）。
  平移和收紧都拒绝——收紧没有意义，而且会让「批准一次」变成改写会话策略的后门。
- 必须给 `justification`。
- **只放宽这一次调用**，不持久化。

没有升级路径的沙箱就是个死胡同：模型撞墙后只能放弃，运维只好全局配
`danger-full-access`，沙箱随即形同虚设。

---

## 按会话模式：事件流即存储

```
effective = 会话日志里最后一条 sandbox/mode 事件 ?? 部署默认值
```

```python
from onemancompany.core.sandbox import set_mode, effective_mode

set_mode(project_dir, "read-only")   # 切换 = 追加一条事件
effective_mode(project_dir)          # 下次调用前 fold 出来
```

好处全来自「不引入额外东西」：

- 重启后仍然有效（事件已落盘，重放即恢复）
- 多会话天然隔离（各自只能看到自己日志里的叠加）
- 没有带外状态（切换动作本身就是那条事件）
- 执行与展示同源（模型看到的和实际生效的是同一份 fold 结果）

事件写在项目已有的 `runtime/events.jsonl` 里，不自造第二套会话状态。

---

## 已知边界

`enforcement` 在 Windows 上**恒为 `partial`**。这是诚实的标注，不是缺陷：

- `Everyone` 的固有写 ACE 仍会通过环境访问检查（保活组不能删）
- 硬链接是文件对象别名，绕得过路径层面的 ACL

这两条是 ACL 机制本身的边界。要求绝对边界的消费方必须把 `partial` 拒之门外，
不能当 `full` 用。

另外两条要留意：

- **Low 标签是常驻的**，会向整棵子树继承。所以代码里有一道保护：工作区落到
  OMC 源码树时会改用 `DATA_ROOT/runtime/workspace`，避免把整个安装目录长期
  降级成 Low。
- **同卷内其他 Low 完整性进程**能写被标签的目录。这是写边界的代价——没有标签，
  受限子进程根本写不进去。

---

## 平台支持

| 平台 | 状态 |
|---|---|
| Windows | ✅ 受限令牌（已真机验证） |
| Linux | ❌ 未实现，`confine()` 抛 `SANDBOX_UNAVAILABLE` |
| macOS | ❌ 未实现，同上 |

Linux/macOS **没有实现就是没有实现**，不装假分支。要补 Linux 只需加一个 bwrap
provider，把 argv 包成 `["bwrap", "--ro-bind", "/", "/", "--bind", root, root, ...]`，
其余逻辑（方言、失败分类、策略解析、升级）一行都不用改——这就是接缝的价值。

---

## 配置

`.onemancompany/config.yaml`：

```yaml
sandbox:
  mode: workspace-write     # read-only | workspace-write | danger-full-access
```

环境变量 `OMC_SANDBOX_MODE` 优先级更高（排障用）。

---

## 验证记录（2026-12-02，Windows 11 / zh-CN）

```
写工作区内部        → rc=0，文件落地，denied=false
写工作区外部        → rc=1，stderr「拒绝访问。」，denied=true，文件不存在
写 C 盘根目录       → 同上被拒
read-only 写工作区  → 同样被拒（不带 --write-sid，天然更严）
runner 未启动       → 报 SANDBOX_UNAVAILABLE，命令不执行
非法升级 / 缺理由   → 拒绝
```

单测：`tests/unit/core/test_sandbox.py`（44 例）。
