<p align="center">
  <img src="img/omc.png" alt="OneManCompany" />
</p>

---

> ## 📌 本仓库相对上游做了什么（2026-11-23 ~ 11-28）
>
> 这是 [1mancompany/OneManCompany](https://github.com/1mancompany/OneManCompany) 的去隐私个人副本。上游功能全部保留，另外陆续做了以下改动：
>
> **🌏 全站中文化**
> - 界面：主界面、看板、离职墙、设置、名册、招聘、像素办公室悬停提示、任务树执行日志、13 家模型供应商说明，累计 300+ 处文本及全部 title / aria-label / placeholder 改为中文。
> - 过程：三条互相独立的 LLM 调用路径（员工 prompt、项目命名 `project_archive.py`、项目完成报告 `vessel.py`）全部注入中文输出约束；实测项目名从 `Task completed in English.` 变成 `已完成：当前一切正常。`
> - 关键设计：只做「显示层映射」不改后端数据，`department` 等参与办公室布局的枚举保持原样，避免界面错位。
> - 外网资源本地化，避免界面因外部链接失效而空白。
>
> **💬 CEO 控制台**
> - 新增 `/stop`、`/del` 斜杠命令；欢迎语与完成卡片中文化。
> - 导入的项目自动补建会话并排到列表最前（原来新项目沉底、发消息 404）。
>
> **📁 右侧实时工作区**
> - 面板随时显示当前打开的文件与文件树；点 HTML 直接 iframe 渲染出真实效果，支持「浏览器打开」新窗口。
> - 同时覆盖「手动点击」和「WebSocket 事件推送」两条联动路径，写完文件面板即时刷新（实测展开 640px、番茄钟页面可预览、审批弹窗同框可操作）。
>
> **📊 项目流程图 / 架构图 / 代码调用图**
> - 三个视图：任务树、运行逻辑（可切「任务依赖 / 代码调用」）、项目架构。
> - 无限画布：任意位置按住拖动平移、滚轮以鼠标为锚点缩放，无边界；托拽大于 3px 时屏蔽节点点击防误触。
> - 空项目自动跳过不烧 token；代码变化后增量补图、手动刷新强制重算；由 AI（EA）生成每节点中文标题、摘要和运行逻辑摘要，签名一致时读缓存不重复调用。
> - 代码调用图：函数节点按调用深度分层，金色箭头=函数调用、紫色◆=Agent 智能匹配，点击看函数详情。
>
> **📥 导入工作空间**
> - 顶栏「📥 导入工作空间」按钮，逐层浏览并选中本地代码目录导入；导入后自动生成任务树 / 项目架构 / 代码调用三图与 CEO 会话，工作区自动展开。
> - 校验拒绝 C 盘、`.onemancompany`、已在项目库内的目录；重复导入直接返回已有项目。
>
> **🗑 项目管理入口**
> - 产品面板卡片 hover 显示「删」、详情弹窗红色删除按钮；确认框明确「导入项目只删公司记录，不动磁盘源码」。
> - 删除失败自动重试、残留目录提供 ♻ 一键 GC；修复「删了还在」的半目录问题与「点项目没反应」的静默失败。
>
> **✅ 审批条例（可逆性 × 影响范围三级）**
> - 从「工具名白名单」重构为 `allow`（只读）/ `audit`（工作区内写入，直接执行并记账）/ `confirm`（项目外写入、删除、发布、权限变更）三级判据。
> - 弹窗说明理由徽章 + 队列数量、增加备注框（附要求给员工）、三个按钮「拒绝 / 稍后处理 / 批准」+「本任务内同类操作不再询问」；关闭弹窗＝稍后处理而非拒绝；右下角待审批浮标。
> - 审批超时改为无限等待（任务暂停而非静默失败）；风险关键词用分词边界不再子串误伤查询类工具；写入审批判据与实际落盘路径使用同一路径围栏；新增审计日志。
>
> **🧠 记忆系统：从手写到自己记**
> - 三层记忆（用户偏好 / 系统约定 / 项目记忆）可在设置面板编辑；新增自动记录层：任务异常、审批被拒、员工主动 `remember()` 均落盘。
> - 用户说的话自动分层：含「以后都 / 一律 / 所有」→ 跨项目用户偏好，含「这次 / 别再」→ 项目记忆，一次性要求不记；发送后 toast 提示。
> - 自动区块用标记包裹，只替换区块内部，手写内容一字不动；带去重与长度上限。
>
> **🐞 工作区 UI 调试器**
> - 预览条「🐞 调试」按钮：绿框框出页面所有元素，点选拖动、8 向手柄缩放、双击改文字、右键菜单把该元素对应的源码行号与代码送进 CEO 输入框，交给 EA 直接改；退出时回滚全部改动。
> - 「元素 → 代码」按 id / class / 文本打分定位到源文件行号；纯前端实现，零后端改动。
>
> **🎨 UI 设计器**
> - 空白画布上直接拖矩形画布局，松手选元素类型（标题/正文/按钮/图片/卡片/区域/输入框/图标/列表/导航栏），三栏布局（页面列表 / 画布 / 属性面板），支持拖动、缩放、双击改字、删除、方向键微调、撤销。
> - 自动存本地 + 后端双写防丢稿；「交给 AI 实现」输出结构化规格（坐标/尺寸/占比/字号/配色/圆角/跳转/备注 + 布局约束）给 EA，而不是截图，让不会写代码的美术生也能先画后实现。
>
> **📄 论文能力**
> - 招募文献研究员「00116 子夜」（Literature Conflict Researcher）；新增 `/论文复现 <要求>` 手动流水线入口，严格只在用户下令后执行。
>
> **📱 手机看板 `/m`**
> - 独立手机页，局域网访问 + 8 位访问口令（cookie 90 天、限速、WebSocket 一并拦截）+ 二维码扫码直达；桌面端布局完全不动。
> - holding 告警按 `decide` / `done` / `stalled` 三类诊断，不再一律显示「挂着没人执行」；手机上可直接裁决 / 放弃 / 清理，形成处置闭环。
>
> **🔒 发布与工程**
> - 发布副本清除个人路径、运行数据、凭证与内网 IP；`start_omc.bat` 改为 `HOST=0.0.0.0` 让手机能连。
> - 写路径围栏防止员工越权落盘；GitHub Actions 全绿：单测 4532 passed / 5 skipped，覆盖率门槛按真实基线调到 93%，npm 发布加 `NPM_TOKEN` 门控（没配密钥也不报红）。
>
> 双击 `start_omc.bat` 启动，电脑看主界面，手机访问 `http://<你的内网IP>:8010/m`。英文文档见 [README_EN.md](README_EN.md)。
>
> 补充资料：[中文文档集](docs/zh/README.md)（API 配置、人才市场目录）、[开发截图工具](devtools/cdp.mjs)、[番茄钟成品示例](examples/tomato-timer/index.html)。

---

<h1 align="center">OneManCompany</h1>

<p align="center"><b>AI 一人公司操作系统</b></p>

<p align="center">
  <a href="https://github.com/asf9sf/OneManCompany/actions/workflows/ci.yml"><img src="https://github.com/asf9sf/OneManCompany/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://www.npmjs.com/package/@1mancompany/onemancompany"><img src="https://img.shields.io/npm/v/@1mancompany/onemancompany?color=cb3837&label=npm" alt="npm version" /></a>
  <a href="https://github.com/asf9sf/OneManCompany/stargazers"><img src="https://img.shields.io/github/stars/asf9sf/OneManCompany?style=social" alt="GitHub stars" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/asf9sf/OneManCompany" alt="License" /></a>
  <a href="https://github.com/asf9sf/OneManCompany/commits/main"><img src="https://img.shields.io/github/last-commit/asf9sf/OneManCompany" alt="Last commit" /></a>
  <a href="https://discord.gg/B6BfZ9tWa"><img src="https://img.shields.io/discord/1352123168498921472?color=5865F2&label=Discord&logo=discord&logoColor=white" alt="Discord" /></a>
  <a href="https://huggingface.co/papers/2604.22446"><img src="https://img.shields.io/badge/%F0%9F%A4%97-Paper-yellow" alt="HuggingFace Paper" /></a>
</p>

<p align="center">
  <a href="https://asf9sf.github.io/OneManCompany/">主页</a>&nbsp;&nbsp;·&nbsp;&nbsp;<a href="README_EN.md">English</a>&nbsp;&nbsp;·&nbsp;&nbsp;<a href="https://asf9sf.github.io/OneManCompany/docs/zh/">文档</a>&nbsp;&nbsp;·&nbsp;&nbsp;<a href="https://one-man-company.com">Talent Market</a>&nbsp;&nbsp;·&nbsp;&nbsp;<a href="https://github.com/asf9sf/OneManCompany/issues">Issues</a>
</p>

> 别人用 AI 写代码，你用 AI 开公司。
>
> Linux 管服务器，OneManCompany 管公司。
>
> 不是造一家公司——是让你造任何一家公司。
>
> 如果这个项目对你有帮助，请点个 ⭐ —— 让更多人发现 OneManCompany。

OneManCompany 是一个开源的 AI 操作系统，让任何人都能在浏览器里组建并运营一整家 AI 驱动的公司。

**你是 CEO——唯一的人类。** 其余所有人——HR、COO、工程师、设计师——都是能独立思考、协作和交付的 AI 员工。（*不摸鱼、不请假、不提涨薪——就是偶尔需要 PUA 一下。*）

⚙️ **不止一家公司，而是任意公司**: *今天做游戏，明天搞漫剧——换个赛道换部剧。* 统一底座屏蔽 AI 差异，技能包即装即用，像给手机装 App。同一套系统，换个方向、换批人，就是一家全新的公司。

🤖 **自研 Agent，但也欢迎高手入驻**: *自带执行引擎、任务调度、重试容错、多 Agent 通信协议。* OpenClaw、Claude Code 等顶级 Agent 都能直接进来当员工。有可视化，但不止是可视化——底下跑着一整套操作系统，你看到的像素风办公室只是冰山一角。

🏢 **真实企业管理**: *面试定去留，考核论功过，晋升凭本事，开除不啰嗦。* 没错，你的 AI 员工会紧张。组织架构、招聘流程、绩效考核、审批链、会议室——参照世界五百强真实管理体系设计。

🤝 **Agent 之间真协作**: *你的团队互相沟通——不只是跟你说话。* 工程师拉设计师对齐，COO 统筹全局，员工之间自己开会拉通——是多 Agent 会议、跨职能委派、结构化交接，不是几个聊天窗口并排放、各干各的。

🛡️ **告别幻觉轮盘赌**: *使用人数和真实评价不会骗人——相信社区的力量。* 受够了 AI 一本正经地胡说八道？我们配套 **[Talent Market](https://one-man-company.com)**——经过真人使用、社区打分的 AI 员工。不是 LLM 自嗨生成的"我精通一切"选手。

📈 **越用越好**: *组织什么都记得——除了被开除的那个人。* 每次复盘和 1-on-1 都会沉淀为工作经验和公司知识库。骂过一次的错误，不会犯第二次。PUA 还不够？开除他，下一个会更乖——还自带前任的教训。

---

## 为什么是 OneManCompany？

今天的 AI 工具帮你完成单点任务——写邮件、生成图片、修 Bug。挺可爱的。OneManCompany 给你**一整个组织。**

- **不是聊天机器人** —— 是一家有组织架构、招聘、任务管理、绩效考核、知识管理的完整公司
- **不是玩具 Demo** —— 交付产品级成果（游戏、漫画、应用——不是"这是初稿，您自己看着改吧"）
- **不是开发框架** —— 是一个开箱即用的平台，浏览器打开就能用，不需要写代码

### 你可以用它构建什么

| AI 公司          | 交付物                                 |
| ---------------- | -------------------------------------- |
| 🎮 AI 游戏工作室 | 产品级游戏，包含完整的试玩和迭代流程   |
| 📖 AI 漫剧工作室 | 连载漫画故事，画风和叙事保持一致       |
| 💻 AI 开发公司   | 端到端交付软件产品                     |
| 🎨 AI 内容工作室 | 营销活动、品牌内容、多媒体制作         |
| 🔬 AI 研究实验室 | 文献调研、数据分析、研究报告           |

这些不是单点 Demo——每家 AI 公司都通过一个完整的 AI 团队协作，产出**产品级交付物**。

### 我们有什么不同

|                    | 典型 Agent 编排工具              | OneManCompany                                                                    |
| ------------------ | -------------------------------- | -------------------------------------------------------------------------------- |
| **Agent 系统**     | 套壳 / 给第三方 Agent 加可视化   | **自研 Agent 运行时**——执行引擎、重试、通信协议，全部从零构建                     |
| **Agent 协作**     | 并行执行，互不交流               | **多 Agent 会议**、跨职能委派、结构化交接                                        |
| **Agent 从哪来？** | 你自己找、自己配                 | **创始高管开箱自带**。其他员工由 HR 从社区验证的**人才市场**招聘                  |
| **管理方法论**     | 即兴发挥，LLM 临场编             | 系统化设计——参照世界五百强企业管理体系                                            |
| **Agent 架构**     | 扁平的任务执行器，自带 Agent     | Vessel + Talent 分离——深度模块化架构，6 类 Harness 协议，3 层定制能力             |
| **执行模型**       | 心跳轮询 / 循环                  | 事件驱动，零空转，按需调度                                                       |
| **组织管理**       | 简单的任务队列                   | 完全参照世界五百强企业架构                                                       |
| **交付成果**       | 单点任务输出                     | 产品级多轮迭代项目交付，带质量关卡                                               |

### 为何能产出产品级成果

零散 AI 工具停留在草稿级输出，OneManCompany 复刻成功企业的完整业务流程，最大限度消除人工干预，端到端交付：

- **企业级任务编排** —— 多智能体系统自动将复杂项目拆分为专业化阶段（需求分析 → 设计 → 开发 → 测试 → 部署），分配负责人，如同真实团队协作。
- **智能人才匹配** —— 招聘智能体为每个岗位匹配合适的 AI 员工——高级工程师、UI/UX 设计师、项目经理——确保专业能力与任务需求精准对齐。
- **闭环管理与组织自进化** —— 项目交付后，系统自动复盘、沉淀经验、优化工作流。每个项目积累的洞察（更优的编码规范、设计反馈、解题策略）都会沉淀为员工级的工作经验和公司级的知识库，让整个组织越用越好。

### 完全参照真实企业架构

- **组织架构与汇报关系** —— 层级管理，部门制
- **招聘与入职** —— HR 搜索人才市场，CEO 面试，自动化入职流程
- **解雇与离职** —— 完整的清理流程，不是直接 `kill -9`
- **绩效考核** —— 季度评分，试用期，PIP，晋升通道
- **任务委派与审批链** —— CEO → 高管 → 员工，每层都有质量关卡
- **会议室** —— 多 Agent 同步讨论，生成会议纪要
- **知识库与 SOP** —— 公司文化、方向文档、工作流定义
- **文件变更审批** —— 员工提议修改，CEO 审查 diff 后批量审批
- **成本核算** —— 按项目追踪 LLM token 用量和 USD 成本
- **1-on-1 辅导** —— CEO 谈话后员工行为永久改变，写进 work principles
- **热重载与优雅重启** —— AI 公司也需要零停机部署

缺了什么？[提个 Issue](https://github.com/asf9sf/OneManCompany/issues) 或者自己来建——这就是开源的魅力。

### 为什么是"操作系统"，而不仅仅是一家公司

公司是具备特定目标和成员的团队——而操作系统是底层基础设施，让你的团队具备可扩展性、灵活性与自我进化能力。OneManCompany 不是造**一家**公司——它让你造**任何一家**公司。三个特征让它是操作系统而不只是一个产品：

1. **统一底座** —— 操作系统屏蔽硬件差异，让你不用关心 CPU 是 Intel 还是 AMD。OneManCompany 屏蔽 AI 差异——你不需要知道员工是基于 Claude Code 还是 OpenClaw，Vessel 统一管理调度、重试、通信。
2. **安装员工，像安装 App** —— 手机 OS 有应用商店，OneManCompany 有 Talent Market。需要设计师？HR 从市场里招一个，即装即用。不好用？PUA 他或者直接开除，下一个会更乖。
3. **同一个系统，不同的公司** —— 同一个 iOS 可以是你的工作手机，也可以是孩子的游戏机——取决于你装了什么 App、怎么设置。OneManCompany 也一样：换 Direction、换 Culture、换 Talent，就是一家完全不同的公司。

### 开放生态，解锁无限可能

OneManCompany 不止于内置能力——它面向全球 Agent 社区开放。

**如果你是 AI 构建者**，你的智能体可以被封装为 AI 员工（游戏开发者、漫画画师、全栈工程师），发布到 Talent Market，赋能成千上万的用户，让你的创作转化为可规模化的价值。

**如果你是 CEO 用户**，你可以直接从市场加载其他人构建的强大 Agent，让它成为你的员工，为你的公司带来更强的交付能力。每个智能体的核心能力被封装为模块化 Skill（如"React 组件开发""2D 角色设计"），可自由组合以应对各类项目。

你不只是在使用 AI——你在领导一支持续成长、动态扩张的组织，以远低于真实团队的成本，交付专业级成果。

---

## 功能展示

<!-- 宫格：每行 2 列，按图片数量自动扩展。添加更多 <td> 即可。 -->
<table>
  <tr>
    <td align="center" width="50%">
      <img src="img/screenshot-main.png" alt="主界面" />
      <br><b>中文主界面</b> — 像素风办公室 + CEO 控制台，全站中文化
    </td>
    <td align="center" width="50%">
      <img src="img/screenshot-workspace.png" alt="实时工作区" />
      <br><b>实时工作区</b> — 点文件树里的 HTML 直接 iframe 渲染真实效果
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="img/screenshot-task-tree.png" alt="任务树" />
      <br><b>流程图 · 任务树</b> — 无限画布平移缩放，节点中文标题与摘要
    </td>
    <td align="center" width="50%">
      <img src="img/screenshot-architecture.png" alt="项目架构" />
      <br><b>项目架构图</b> — 按入口层 / 文档说明等分层展示代码结构
    </td>
  </tr>
  <tr>
    <td align="center" width="50%">
      <img src="img/screenshot-mobile.png" alt="手机看板" />
      <br><b>手机看板 /m</b> — 局域网 + 访问口令，随时掌握公司状态
    </td>
    <td align="center" width="50%">
      <b>以上截图均由本项目实际运行生成</b><br>
      使用番茄钟项目演示：从「导入工作空间」到任务树、架构图、实时预览，全程自动。
    </td>
  </tr>
</table>

<table>
  <tr>
    <td width="33%">
      <h3>🏢 像素风办公室</h3>
      打开浏览器就是一间复古办公室。AI 员工坐在工位上，任务进度、会议状态——全部实时可视化。
    </td>
    <td width="33%">
      <h3>🤝 多Agent会议</h3>
      员工需要对齐时自动拉会，不用你盯着。想微操？直接加入会议，亲自指挥。
    </td>
    <td width="33%">
      <h3>🔍 你来定管多细</h3>
      甩手掌柜？只看最终结果。控制狂？加入讨论、逐行 review diff、中途辅导员工。从"给我看结果"到全程微操，粒度你说了算。
    </td>
  </tr>
  <tr>
    <td>
      <h3>🏪 人才市场</h3>
      不是又一个"自己接 agent"的框架。HR 搜索社区认证市场、面试候选人、自动入职——你只需要说"我需要一个设计师"。
    </td>
    <td>
      <h3>🧠 1-on-1 辅导</h3>
      不是改一次 prompt 就完了。坐下来跟员工谈，说清楚你要什么——这会变成永久的工作经验。下次任务，他已经知道你的标准了。
    </td>
    <td>
      <h3>📊 绩效考核</h3>
      季度考评，后果真实。试用期、PIP、晋升——或者直接开除。你的 AI 员工知道利害关系。没错，他们会紧张。
    </td>
  </tr>
  <tr>
    <td>
      <h3>🔁 迭代管理</h3>
      V1 → V2 → V3 → "还是第一版好。" 熟悉吗？每个项目都有结构化的版本管理和完整历史。团队反复迭代直到你满意——或者直到你发现第一版其实就挺好。
    </td>
    <td>
      <h3>👔 招聘与开除</h3>
      一键从人才市场招人。不行？辅导、PIP、开除——下一个会更听话。
    </td>
    <td>
      <h3>🔄 自进化</h3>
      员工在 PUA 中成长，在复盘中成才，在不断参与项目中成"神"。组织也在进化——同类任务自动沉淀为工作流，只会越来越顺。
    </td>
  </tr>
</table>

---

## 演示

<table>
  <tr>
    <td align="center" width="50%">
      <a href="https://asf9sf.github.io/OneManCompany/#demos">
        <img src="https://github.com/asf9sf/OneManCompany/releases/download/demos/lets-make-a-game.gif" alt="做个游戏" width="100%">
      </a>
      <br><b>「做个游戏」</b>
      <br><i>CEO 一句话 —— 团队自主完成整个游戏开发。</i>
    </td>
    <td align="center" width="50%">
      <i>更多演示即将上线 —— <a href="https://github.com/asf9sf/OneManCompany/issues">提个需求</a></i>
    </td>
  </tr>
</table>

<p align="center"><a href="https://asf9sf.github.io/OneManCompany/#demos">在官网查看完整视频 →</a></p>

---

## 运作原理

打开浏览器，你看到一间像素风办公室。你的 AI 员工正坐在工位上，假装很忙的样子。

你输入：*"做一个手机端的解谜游戏"*

1. 你的 **EA** 接收任务并路由
2. 你的 **COO** 拆解任务，分派给合适的员工
3. 工程师、设计师、QA **自主工作**
4. 需要对齐时，他们会开**会议**
5. 工作经过**评审、迭代和质量关卡**
6. 你收到通知，审批最终成果

**你来管理，AI 来执行。**

```text
CEO（你，唯一能喝咖啡的人）
  └── EA ── 任务路由、质量把关
        ├── HR ── 招聘、绩效考核、晋升
        ├── COO ── 运营、任务分派、验收
        │    ├── 工程师 (AI)  ← 从人才市场招聘
        │    ├── 设计师 (AI)  ← 从人才市场招聘
        │    └── QA (AI)      ← 从人才市场招聘
        └── CSO ── 销售、客户关系
```

**创始团队（EA、HR、COO、CSO）** 开箱即用。需要更多人手？HR 搜索**人才市场**即可。

### Vessel + Talent 系统

想象一下 **EVA 或高达** —— 一台强大的机体，注入不同的驾驶员就能发挥不同的能力。

- **Vessel（躯壳）** = 执行容器。定义员工如何运行：重试策略、超时、工具权限、通信协议。
- **Talent（灵魂）** = 能力包。带来技能、知识、性格和专属工具。
- **Employee（员工）** = Vessel + Talent。从人才市场招聘，系统自动完成注入。

> Vessel 架构详解见 [docs/vessel-system_zh.md](docs/vessel-system_zh.md)。

---

## 快速开始

### 前置要求

- **Python 3.12+**（必需）
- **Git**
- 可选：**UV**（推荐，自动管理隔离 Python 与依赖）；没有 UV 也能用 pip

本机验证过的启动命令（仓库根目录执行）：
```bash
PYTHONPATH=src .venv/Scripts/python.exe -m onemancompany.main   # Windows
PYTHONPATH=src .venv/bin/python -m onemancompany.main           # macOS / Linux
```
默认监听 `0.0.0.0:8010`（可用 `HOST` / `PORT` 环境变量覆盖）。

### 3 步跑起来（clone 这个 fork）

```bash
# 1. 克隆
git clone https://github.com/asf9sf/OneManCompany.git
cd OneManCompany

# 2a. 用 UV（推荐，自动装 Python 3.12 + 全部依赖）
bash start.sh

# 2b. 或者用 pip（已有 Python 3.12 时）
python -m venv .venv
source .venv/bin/activate          # Windows: .venv\Scripts\activate
pip install -r requirements.txt
python -m onemancompany.main

# 3. 浏览器打开
#   http://localhost:8000   （bash start.sh 路径）
#   http://localhost:8010   （python -m 直接启动 / Windows start_omc.bat）
```

Windows 用户还可以双击 `start_omc.bat`，但需先按 2b 建好 `.venv`（脚本会给出提示）。
首次进入页面：右上角齿轮 → API Connections → Custom Provider 填 Base URL / API Key / Model 保存即可用。
手机同 WiFi 打开启动横幅里打印的 `/m` 地址，首次需输入 8 位访问口令。

> 上游官方的 `npx @1mancompany/onemancompany` 会拉取**上游**包，不包含本 fork 的改动；
> 想用这里的功能请从 `git clone` 开始。

依赖文件：

| 文件 | 用途 |
| --- | --- |
| `pyproject.toml` | 权威依赖定义 + 命令行入口（`pip install -e .`） |
| `requirements.txt` | 运行时依赖，方便 `pip install -r` |
| `requirements-dev.txt` | 测试/开发依赖 |
| `uv.lock` | UV 精确锁文件（`start.sh` 用） |

### 执行模式

创始员工（EA、HR、COO、CSO）支持两种执行模式，可在设置中切换：

| 模式 | 说明 | 要求 |
| --- | --- | --- |
| **Company Hosted Agent** | OMC 自建 Agent，通过 OpenRouter 调用 LLM | OpenRouter API Key（设置流程中配置） |
| **Claude Code** | 能力更强，更省 token 开销 | 需要安装 [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code) + [Claude Pro/Max 订阅](https://claude.ai) |
| **OpenClaw** *(即将推出)* | 开源替代，支持多种 LLM 后端 | 需要安装 [OpenClaw CLI](https://github.com/openclaw/openclaw) + 兼容的 LLM API Key |

默认使用 Company Hosted Agent，无需额外订阅即可开始。使用 Claude Code 或 OpenClaw 前需先安装对应 CLI，详见[执行模式文档](https://asf9sf.github.io/OneManCompany/docs/zh/guide/execution-modes/)。

<details>
<summary><b>Linux / macOS (UV installs everything)</b></summary>

```bash
git clone https://github.com/asf9sf/OneManCompany.git
cd OneManCompany
bash start.sh              # installs UV + Python 3.12 + deps, launches setup wizard on first run
```

`start.sh` also accepts `bash start.sh init` (setup wizard only) and `bash start.sh --port 8080`.

</details>

<details>
<summary><b>Windows</b></summary>

```bat
git clone https://github.com/asf9sf/OneManCompany.git
cd OneManCompany
py -3.12 -m venv .venv
.venv\Scripts\pip install -r requirements.txt
.venv\Scripts\python -m onemancompany.main
```

Or double-click `start_omc.bat` after creating `.venv`. It listens on `0.0.0.0:8010` so a phone on the same WiFi can open the `/m` panel.

</details>

### Restart / reconfigure

```bash
cd OneManCompany
bash start.sh                            # normal start
bash start.sh init                       # re-run setup wizard
HOST=127.0.0.1 PORT=8080 bash start.sh   # custom bind address / port
```

### Uninstall

This fork has no uninstall command. Delete the directory; all runtime data lives in `.onemancompany/` — back it up first if needed.

### 配置文件

| 文件                         | 用途                                   |
| ---------------------------- | -------------------------------------- |
| `.onemancompany/.env`        | API Keys（OpenRouter、Anthropic 等）   |
| `.onemancompany/config.yaml` | 应用配置（人才市场 URL 等）            |
| 浏览器 Settings 面板         | 前端偏好设置                           |

---

## 愿景 & 路线图

**近期目标：** 一年内赋能 100 家 AI 一人公司。

**长期愿景：** 重构 AI、人和组织的关系。

| 层级                       | 方向                   | 举例                                             |
| -------------------------- | ---------------------- | ------------------------------------------------ |
| 🔧 **更强的 AI Agent**     | 让每个员工更强         | 增强沙箱、更好的工具使用、更强的代码执行         |
| 🏢 **更高效的组织**        | 让公司运转更流畅       | CEO 体验优化、高级任务调度、多 Agent 协作        |
| 🌐 **AI 原生生态**         | 构建繁荣的开放生态     | 人才市场扩展、第三方工具/API、社区贡献           |

### TODO

- [ ] 更多内置工具（看板、进度可视化、甘特图等）
- [ ] 可选前端主题（未来风、赛博朋克、简约风、像素风等）
- [ ] 更多 LLM 提供商（Ollama 本地部署、Azure OpenAI、AWS Bedrock 等）
- [ ] 更高效的 AI 协作（多 Agent 交接、并行执行、冲突处理）
- [ ] 更高效的 Company-hosted Agent Vessel 逻辑（智能重试、上下文延续、成本感知调度）

欢迎贡献代码，我们鼓励 vibe-coding。AI 贡献代码请遵照 [vibe-coding-guide](vibe-coding-guide.md)。

这是一份动态计划——[提需求](https://github.com/asf9sf/OneManCompany/issues) 或 [直接贡献代码](https://github.com/asf9sf/OneManCompany/pulls)，都欢迎。

---

## 文档

**[完整文档站](https://asf9sf.github.io/OneManCompany/docs/zh/)** —— 功能指南、使用说明、技术参考。

| 用户指南 | 说明 |
| --- | --- |
| [快速上手](https://asf9sf.github.io/OneManCompany/docs/zh/guide/getting-started/) | 首次启动到完成第一个任务 |
| [执行模式](https://asf9sf.github.io/OneManCompany/docs/zh/guide/execution-modes/) | Company Hosted Agent vs Claude Code |
| [任务管理](https://asf9sf.github.io/OneManCompany/docs/zh/guide/task-management/) | 创建、分派、审批、迭代 |
| [招聘与人才市场](https://asf9sf.github.io/OneManCompany/docs/zh/guide/hiring/) | 搜索、面试、入职 AI 员工 |
| [1-on-1 辅导](https://asf9sf.github.io/OneManCompany/docs/zh/guide/coaching/) | CEO 指导，永久改变员工行为 |
| [绩效管理](https://asf9sf.github.io/OneManCompany/docs/zh/guide/performance/) | 考核、PIP、晋升、解雇 |

| 技术参考 | 说明 |
| --- | --- |
| [架构](docs/architecture_zh.md) | 系统架构、图表、模块索引、设计哲学 |
| [Vessel 系统](docs/vessel-system_zh.md) | Vessel + Talent 深度解析、Harness 协议 |
| [任务系统](docs/task-system_zh.md) | 任务状态机 |
| [编码规范](vibe-coding-guide.md) | 编码指南、测试规则、代码风格 |
| [更新日志](CHANGELOG.md) | 版本历史 |

---

## 社区 & 贡献

- **开发 Talent** —— 为人才市场创建新的 AI 员工类型
- **开发工具** —— 添加集成（API、服务、平台）
- **改进 OS** —— 核心引擎、前端、文档
- **分享 Demo** —— 展示你的 AI 公司能做什么
- **报告问题** —— 帮我们发现和修复 Bug

<p align="center">
  <a href="https://asf9sf.github.io/OneManCompany/join/"><img src="docs/join/entry-qr.png" alt="OMC 微信社区永久入口二维码" width="200" /></a>
  <br />
  <sub>扫码打开 OMC 微信社区永久入口</sub>
</p>

详细编码规范见 [vibe-coding-guide.md](vibe-coding-guide.md)。

---


---

## 引用

如果你在研究或项目中使用了本项目，请引用：

```bibtex
@software{onemancompany2026,
  title = {OneManCompany: The Agent Operating System for One-Person Companies},
  author = {Zhengxu Yu, Fu Yu, Zhiyuan He, Yuxuan Huang, Lee Ka Yiu, Meng Fang, Weilin Luo, Jun Wang},
  email = {yuzxfred@gmail.com},
  url = {https://github.com/asf9sf/OneManCompany},
  year = {2026},
  license = {Apache-2.0}
}
```

---

## 相关链接

**[Talent Market](https://one-man-company.com)** — 社区验证的 AI 员工市场（养🦞的人还不知道🦞养熟怎么用？放到市场上来卖吧）

**[Talent Template](https://github.com/1mancompany/talent-template)** — 构建自定义 Talent 的模板仓库

---

## 许可证

[Apache License 2.0](LICENSE) — 允许商业使用和二次开发，需保留归属信息。
