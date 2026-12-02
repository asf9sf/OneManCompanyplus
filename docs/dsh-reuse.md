# 从 DSH 复用什么（调研结论 + 待办清单）

> 来源：`deepseek-ai/deepseek-harness`（MIT，默认分支 `master`）。
> 本地缓存在 `omc/_dsh_src/`，`repo/` 是源码快照，`pkg/` 是各包中文 README。
> 调研范围：**56 个包、90+ 个 seam、1475 份文档**。

## 为什么会有这份文档

一人公司的 agent 跑在 LangGraph 上，和 DSH 不是同一套技术栈，**不能直接搬代码**。
但两边解决的是同一批问题：长会话会撑爆窗口、多角色会互相覆盖、agent 会原地打转、
任务会自我增殖。DSH 在 TypeScript 里把这些问题趟平了，结论是可迁移的。

筛选标准只有一条：**OMC 现在真的缺，且不依赖 Cordis / TypeScript 运行时**。
56 个包里够格的只有 6 个，另有 3 个值得借鉴思路。

---

## 已完成

### 1. 工具结果溢出：首尾保留（`core/tool_limits.py`）

**原来什么样**：超限就落盘，但只给前 2000 字。

```python
preview = result_text[:PREVIEW_SIZE]   # 旧实现
```

**问题**：很多工具的结论在**末尾**。`bash` 跑测试，失败信息在最后几行；编译汇总在结尾；
`exit status` 也在最后。只截头部的话，模型看到一屏热身输出，看不到它要的那一行，
只好再 `read` 一遍全文——白花一次往返。

**DSH 怎么做**（`dsh-spill-policy`）：预算在首尾各分一半，中间省略，末尾给一条
明确的定位信息：

```
<保留的头部>

[... omitted ...]

<保留的尾部>

(Omitted N bytes. M lines total. Full result stored at: <path>
Use read("<path>", offset=N, limit=M) to page through it, or grep this path to search within it.)
```

**实现要点**

- 切分回退到**换行边界**，避免半行——半行容易被模型当成输出损坏
- 省略量按 **UTF-8 字节**报，不是字符
- 提示本身计入预算；路径很深的 Windows 目录会把预览挤掉，这时**提示优先**
- 落盘失败**原样返回**：工具调用本身成功了，不能因为存不下副本把它降级成错误

**测试**：`tests/unit/core/test_tool_limits.py`（15 例），核心那条是
`test_tail_conclusion_survives`——尾部报错必须还在。

---

### 2. 上下文压缩：表面投影（`core/compaction/`）

**原来什么样**：完全没有压缩。同一个 `thread_id` 会被反复 `run()`，每次都往
LangGraph 的 checkpointer 里追加一对 `SystemMessage + HumanMessage`，历史只增不减。
长跑节点迟早撞窗口上限，而且是**在任务正中间炸**。

**DSH 怎么做**（`dsh-compaction` + `dsh-compaction-basic`）：核心不是"删历史"，
而是**日志一条不改，只加一层表面投影**：

```ts
surfaceOp: { op: 'replace', startSeq, endSeq }   →  一条 user 角色的摘要消息
```

原始事件全留在日志里，`deriveMessages()` 投影时才遮蔽。回放确定性、崩溃可重建。

**我们的落点**：LangGraph 的 `pre_model_hook`。它每次 LLM 调用前运行，返回
`{"llm_input_messages": [...]}` **只替换这一次的输入，不改图状态**——等价于 DSH 的
表面投影，只不过投影的是 state 而不是事件日志。

```
messages（图状态，完整，可回放）
   ↓ pre_model_hook 投影
[System 前缀] + [<compacted-summary>] + [近期原文]
   ↓
   模型看到的历史
```

**三个必须一起抄的细节**

| 细节 | 不这么做会怎样 |
|---|---|
| **工具配对边界**：`messages[cut]` 不能是 `ToolMessage` | 投影后保留区以孤立 `ToolMessage` 开头，请求直接 400，报错信息还很难懂 |
| **系统提示永不进压缩区** | 摘要里没法还原角色设定，模型忘记自己是谁 |
| **摘要失败降级为全量历史** | 摘要服务抖一下，整轮任务跟着死 |

**摘要模板**（`compaction/summarize.py`）是 DSH 的八段固定结构。值钱的不是措辞，
是**结构稳定**：每次摘要格式一样，才能当稳定前缀复用。里面有一条容易漏的规则：

> 已有 `<compacted-summary>` 时，它是上一份检查点——保留仍为真的事实、丢掉过期的、
> 合并成单一摘要，**不要逐字复制**。

不写这条，反复压缩会把同一段内容层层堆叠，摘要最后比原文还长。

**配置**（`.onemancompany/config.yaml`）

```yaml
compaction:
  enabled: true
  context_window: 128000
  threshold_ratio: 0.8
  headroom_tokens: 16384
  retain_tokens: 20000
  max_summary_chars: 8000
  max_passes: 2          # 一轮压不到阈值以下就再压一轮（DSH compactionRetries）
  prune:                 # 压缩前先做确定性剪枝，剪够就完全不发摘要请求
    enabled: true
    threshold_chars: 8192
    head_chars: 4096
    tail_chars: 1024
```

`threshold = min(window × ratio, window − headroom)`，取更保守的那个。窗口比 headroom
还小时阈值会塌成 1，压缩永远触发不了——这种病态配置在 `validate()` 阶段就拒掉。

**一个刻意的取舍：不用 tiktoken**。它首次运行会往用户目录写编码表，而本项目的硬约束是
不往 C 盘写东西；DSH 自己也说预算是"估算值"。改用字符构成估算（CJK 1 token/字，
其余 0.3），整体偏高估，属于安全方向。

**测试**：`tests/unit/core/test_compaction.py`（36 例），最关键的是
`test_retained_prefix_is_not_a_loose_tool_message`。

---

### 3. 任务板：CAS + 上限 + 写域（`core/task_tree.py`）

**原来什么样**：内存单例 + 文件锁（`get_tree` / `save_tree_async`）解决了同进程内的
stale-read 覆盖，也已经有 `depends_on` 依赖图和 `retry_count` 上限。但**没有任何版本号**。

**为什么需要版本号**：状态判断和状态写入之间有时间差。典型事故是
「读到 HOLDING → 准备挂巡检 → 这期间节点已被解雇/归档 → 巡检还是挂上去了」。
版本号把这段窗口显式暴露出来，而不是让它静默生效。

**DSH 的三道防线**（`dsh-agent-team`），全部照搬：

| 机制 | 我们的实现 | 作用 |
|---|---|---|
| `expectedRevision` 乐观锁 | `TaskTree.update_node(expected_revision=...)` | 过期写入抛 `StaleRevision`，不静默覆盖 |
| `maxTasks` 上限（默认 256） | `TaskTree.max_nodes` + `TaskBoardFull` | 自我增殖的硬止损，**不复用 id** |
| `writeScopes` 重叠 | `find_write_scope_overlaps()` | 两个任务改同一批文件时警告，**不阻止** |

**实现上的取舍**

- `revision` 只由 `update_node()` 推进。老代码直接 `node.status = ...` 不会推进它——
  所以它**保护的是走 update_node 的写入**，不给存量调用点制造误报。这是渐进式
  而不是一刀切。
- 不可变字段（`id` / `parent_id` / `children_ids` / `revision` / `project_id`）在
  `update_node` 里直接拒掉。允许改 `revision` 等于没有锁。
- 写域归一化做了**小写**——目标是 Windows，`Src/A.py` 和 `src/a.py` 是同一个文件。
- 前缀判定必须落在路径分隔符上：`src/app` 和 `src/application` 不能算重叠。
- 只看 `PENDING` / `PROCESSING` / `HOLDING` 的节点；已完成的文件不会再动。
- **只警告不阻止**：bash、格式化工具、代码生成器都能绕过任何静态声明，做成门禁
  只会逼人乱填。

**配置**

```yaml
task_tree:
  max_nodes: 256
```

现有 18 棵树最大 49 节点，256 不会误伤。

**测试**：`tests/unit/core/test_task_board_guard.py`（26 例），含老 yaml 兼容性
（没有 `revision` / `write_scopes` 的存量文件必须能读）。

---

## 待办

下面每一项都标了**DSH 的做法**、**OMC 现状**、**落地要点**、**参考源码路径**，
可以直接当任务描述用。

### 4. `repeat-tool-reminder` —— 实时打断循环（半天）

**DSH**：在 `tools/post-execute` 注入一句提醒，模型当场就知道自己在原地打转。
阈值 `[3, 5, 8]`；3 次给短提醒，5/8 次带参数预览。

四个细节决定它会不会变成噪音：

| 机制 | 值 | 为什么 |
|---|---|---|
| `restartCountAfter` | `wait_agent` / `job_output` / `ask_user_question` | 反复**等待**不是循环，要重置计数 |
| `exclude` | `todo_write` / `team_task_update` / `update_goal` | 记录类调用对链**透明**（不计数也不重置），否则「grep → 记待办 → 继续 grep」会掩盖循环 |
| 被拒绝的调用**也计数** | — | 反复撞同一个拒绝正是要打断的循环 |
| 仅建议不否决 | — | 合理的幂等轮询不该被拦 |

**OMC 现状**：`core/watchdog.py` 是**事后**读 `events.jsonl` 做分析
（`collect_events` → `analyze_node`）。模型转圈十几轮之后我们才发现。

**两者是互补而不是替代**：一个实时、一个事后。落地位置是 `tool_registry.execute_tool()`
——那是所有工具调用的唯一入口，和 DSH 的 `tools/execute` 流水线等价。

**参考**：`pkg/guard_repeat-tool-reminder.md`，
`repo/packages/guard/repeat-tool-reminder/src/index.ts`

---

### 5. `jobs` 的「没 controller 不许 start」（2 小时）

**DSH**：没有挂载控制器时，`start()` 直接失败并说明「缺少控制器」，**而不是启动一个
agent 永远收不到也停不掉的任务**。

原文：

> 只有附加了服务于所有者的控制器时，生产方才能启动工作……组合中未加载任何控制器的
> agent 无法启动后台工作；`start()` 会以指出缺失控制器的消息失败，而不会启动 agent
> 永远无法收集或停止的工作。

**OMC 现状**：holding 裂变事故的根因就是「起了任务没人收」。

**落地要点**：在后台任务启动入口加一道检查——没有消费者（没人会读它的结果、没人能停它）
就拒绝启动，并给出明确原因。这是一行约束，但能断掉一整类事故。

**参考**：`pkg/jobs_jobs.md`（「启动后台工作需要一个控制器」一节）

---

### 6. `permission-presets` 的捆绑（半天）

**DSH**：把「沙箱模式 + 审批策略」打包成人类能懂的一个名字，而不是两个正交旋钮。

```yaml
presets:
  workspace-write:    { sandbox: workspace-write,    approval: ask }
  danger-full-access: { sandbox: danger-full-access, approval: never }
```

不匹配任何预设的组合显示为 `custom`——**能离开但不能主动选**。这个名字保留给"推导出的
状态"，不是用户选项。

**OMC 现状**：已经有沙盒模式（`core/sandbox/`）和 approval 分级（`core/approval.py`
按可逆性分级），但对用户是两个旋钮。正好缺这一层胶水。

**参考**：`pkg/interaction_permission-presets.md`

---

### 7. `fs-observation-policy`：改了要拒，不只是读没读（半天）

**DSH**：要求先读再改；**并且检查文件自读取后有没有变化**，变了就拒绝并提示重读。
读取缺失路径会授权"带防护的创建"，同时仍防止覆盖并发创建的文件。

**OMC 现状**：`common_tools.py` 有「写前必读」：

```python
return _tool_error(f"Must read before overwriting: {file_path}", ...)
```

但只检查**读过没**，不检查**读完之后有没有被别人改过**。多员工并行时这就是
静默覆盖。

**落地要点**：`read()` 时记 `(mtime_ns, size)` 或内容哈希；`write()` / `edit()` 时比对。
不一致就拒绝并提示重读。注意 DSH 的已知限制：**观察记录不持久化**，恢复的会话必须
重新读——这个代价是明确接受的。

**参考**：`pkg/fs_fs-observation-policy.md`

---

### 8. `schedule`：重启只补最近一次错过的（半天）

**DSH**：

> 重启后，重复任务只发送**最近一次**错过的发生时点。

**OMC 现状**：`core/system_cron.py` 只有 `last_run`，**没有任何 catch-up 逻辑**。
需要确认主循环的实际行为——如果停机两小时后重启会把错过的全部补发一次，那可能是
holding 裂变的另一半原因。

**落地要点**：算 `missed = (now - last_run) / interval`，只补最后一次，其余丢弃并记一行日志。

**参考**：`pkg/schedule_schedule.md`

---

### 9. `agent-instructions`：按「具体度」截断（小）

**DSH**：字节预算超了时，**较宽泛的文件先省略，最具体的（最贴近当前目录的）最后截断**。
按具体度排序而不是按大小。

**OMC 现状**：待确认是否有 AGENTS.md 一类的链式加载。

**参考**：`pkg/context_agent-instructions.md`

---

## 2026-12-02 追加：压缩补齐到 DSH 的完整管线

上次只做了「投影 + 摘要」，对照 `compaction-basic` 还差三样，这次补上：

| DSH 机制 | 我们的实现 | 效果 |
|---|---|---|
| `compaction-tool-result-pruner` | `compaction/prune.py` | 超过 8192 字符的工具结果只留头 4096 + 尾 1024；**不调模型** |
| 修剪后重新计量，够了就跳过摘要 | `mode="prune_only"` 分支 | 省掉一次最贵的调用；消息一条不丢 |
| `compactionRetries: 1` | `max_passes: 2`，保留预算每轮减半 | 留区里有压不掉的巨大消息时，再来一轮 |
| 缓存摘要必须对应同一段历史 | 缓存改存 `(cut, fingerprint, summary)`，命中前重算指纹 | 修掉「同 node 不同 thread 串用摘要」的隐患 |

还差一样没做：**溢出恢复**（provider 报 `CONTEXT_WINDOW_EXCEEDED` 后强制压缩并重试）。
它需要挂在 LLM 调用层而不是 `pre_model_hook` 上，等有真实溢出样本再做。

**多轮压缩的准确说法**：跨轮次一直会压（每次 LLM 调用前重新判定）；一次调用内最多
压 2 轮。跨轮的压法是**增量合并**——切点后移时只摘要新增的那一段，让模型并进旧检查点，
成本只和增量有关，不会每轮把整段历史重读一遍（否则是 O(n²) 烧 token）。切点没动时
直接命中缓存，一次模型调用都不花。图状态始终没被改，摘要只是这一轮的投影。

---

## 插件市场里还有什么值得抄

28 个包文档（`_dsh_src/pkg/`）里，比现有实现更好的东西按性价比排序：

### 1. `agent-instructions`（最值得做）

DSH 不让 agent「导入后猜项目是什么」，而是**加载工作区自己的指令链**：
`$DSH_HOME/AGENTS.md` → 项目根到当前目录每一层的 `AGENTS.md` / `CLAUDE.md`，
`.git` 标记项目根；同一目录里 `CLAUDE.md` 和 `AGENTS.md` 内容相同就只渲染一次。
第一次请求注入一次基线，之后只有文件真的变了才补一条变更消息（按 SHA-1 去重）。

对 OMC 的意义：比「导入时让 LLM 一次性读 50 个文件」更便宜、更持久、更准。
导入分析是一次性的，模型读完就忘；AGENTS.md 是每次请求都在的常驻上下文。
下一步应该做的是：**给项目加「生成 AGENTS.md」的动作**，而不是把一次性分析做大。

### 2. `token-meter`（准度）

DSH 每个决策都用同一套计量：压力、保留、选区、剪枝收益都由 meter 定价；
我们目前是字符估算（CJK 1/字，其余 0.3）。不换 tiktoken 的前提下，可以照它的
「按路由/模型分别配置窗口与输出预留」做 `modelPolicies`，现在只有一个全局窗口。

### 3. `repeat-tool-reminder`（防原地打转）

同一工具 + 同一参数连续 3/5/8 次就提醒一次；只建议不阻止；新的用户消息清零。
我们的 `watchdog` 是**事后**看轨迹，这个是**当场**打断循环，互补。
注意它的 `restartCountAfter`：`wait_agent` / `job_output` / 提问用户不算重复。

### 4. `permission-presets`（把「沙盒 + 审批」捆成一个名字）

现在 `sandbox.mode` 是一档、审批又是一套，用户要分别理解。DSH 的 preset 是
「read-only / workspace-write / danger-full-access」一个词同时决定两边。

### 5. `fs-observation-policy`（改之前必须读过）

编辑一个从没读过的文件 → 拒绝。能挡掉「模型凭记忆改文件」这类最危险的幻觉。
实现成本低（记录每个文件最近一次 read 的 digest）。

### 6. `schedule`（重启只补最近一次错过的）

OMC 的定时任务重启后会把错过的一串全补跑，容易雪崩。DSH 只补最近一次。

---



| 包 | 体量 | 原因 |
|---|---|---|
| `client/*` | 27MB / 3777 文件 | 整个 Web 前端，OMC 有自己的 |
| `api/*` | 3.4MB | HTTP 网关层，OMC 是 FastAPI |
| `experimental/*` | 25MB | 实验性，大半绑定自家运行时 |
| `typert` / `ptc-runtime` | 2MB | TypeScript 类型系统 + PTC 运行时 |
| `shared-texture` / `acp` | — | GPU 帧转发 / 编辑器协议 |
| `llm/*` | 2.4MB | OMC 自己的 provider 抽象够用 |
| `sandbox/*` | — | 已抄完（见 `docs/sandbox.md`） |

---

## 重新拉源码的方法

`omc/_dsh_src/` 里的快照可能过期，需要时重拉：

```bash
BASE="https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/master"

# 单文件
curl -sSL --noproxy '*' --compressed -m 40 -o out.md "$BASE/docs/architecture.zh.md"

# 整棵树的路径列表（9MB，一次拿全量）
curl -sSL --noproxy '*' --compressed -m 240 -o tree.json \
  "https://api.github.com/repos/deepseek-ai/deepseek-harness/git/trees/master?recursive=1"
```

两个坑：

1. **默认分支是 `master` 不是 `main`**——用 `main` 会全部 404。
2. **`curl` 必须加 `--noproxy '*'`**——这台机器的 `HTTP_PROXY` 指向已死的 8097，
   不加会超时返回 `000`。

---

## 一句话总结

DSH 值得抄的不是代码，是**这些决定**：

- 溢出要能**取回**，不是丢掉（首尾保留 + 定位信息）
- 压缩要**不改日志**，只加投影（可回放）
- 并发要**显式版本号**，不要静默覆盖
- 上限要**报错**，不要复用 id
- 护栏要**建议**，不要否决
- 等待不是循环，记录不是进展
