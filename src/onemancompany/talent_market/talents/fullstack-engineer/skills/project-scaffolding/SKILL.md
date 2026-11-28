---
name: project-scaffolding
description: 多文件项目的目录结构、启动脚本、依赖管理规范。需要 npm/pip 装包、要跑构建、要起多个服务时使用。
autoload: true
---

# 项目搭建规范

## 什么时候需要多文件

单文件 HTML 能解决 80% 的需求。只有以下情况才拆多文件：

- 代码超过 1500 行，单文件维护困难
- 需要后端 API（数据要跨设备共享）
- 需要构建流程（TypeScript、打包、压缩）
- 需要第三方 npm 包（图表库、编辑器等）

## 标准目录结构

```
<项目工作区>/
├── index.html          # 入口
├── assets/             # 静态资源
│   ├── style.css
│   └── app.js
├── src/                # 源码（需要构建时）
├── package.json        # Node 依赖
├── README.md           # 中文使用说明
└── .gitignore          # node_modules, dist 等
```

## 依赖管理

**当前工作目录就是项目工作区**，装依赖的命令会落在正确位置：

```bash
# Node
npm init -y
npm install <pkg>          # 装到 ./node_modules

# Python
pip install <pkg>          # 或用 venv
```

装上依赖后必须在 README 里写清楚：
- 装了哪些包、各自什么用途
- 老板拿到后怎么重新装（`npm install` 一条命令即可）

**注意**：不要往 OMC 源码目录装任何东西。如果你发现 `pwd` 不在项目工作区里，
用 `cd "<项目工作区路径>"` 切过去再执行。

## 启动脚本

给老板用的项目必须有一键启动方式：

- 纯静态：直接说明"双击 index.html"
- 需要服务：写 `start.bat`（Windows）和 `start.sh`，内容是起服务 + 打开浏览器
- 需要后端：写清楚先后顺序（先起后端，再开前端）

`.bat` 文件必须是 **纯 ASCII + CRLF 换行**，否则 Windows cmd 会因编码问题乱码崩溃。
中文提示放进 `.md` 或 `.txt`，不要写进 `.bat`。

## 构建验证

带构建的项目，交付前必须真的跑一遍：

```bash
npm install     # 确认依赖能装上
npm run build   # 确认能构建成功
```

构建报错就修，不要留着"理论可行"的状态交付。