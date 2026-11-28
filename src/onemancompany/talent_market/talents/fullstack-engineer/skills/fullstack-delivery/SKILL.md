---
name: fullstack-delivery
description: 从模糊需求到可运行项目的完整交付流程，含技术选型、实现、验证三阶段的标准动作。
autoload: true
---

# 全栈交付流程

## 一、技术选型：先定形态，再定栈

拿到需求先回答一个问题：**这东西交付后，老板怎么打开它？**

| 交付形态 | 选型 | 验证方式 |
|---|---|---|
| 双击就能看 | 单文件 HTML，CSS/JS 全内联 | `node --check` + 起服务 curl |
| 要能存数据 | 单文件 HTML + localStorage | 检查读写路径，验证刷新不丢 |
| 要能协作 | 前端 + 后端 API | 起后端，curl 打接口 |
| 命令行工具 | 单个 Python/Node 脚本 | 直接跑一遍看输出 |
| 要打包分发 | 前端构建产物 | 必须真的跑通 build |

**铁律：默认选最轻的方案。** 能用单文件解决就绝不上框架——老板要的是能用的东西，不是你炫技。

## 二、实现阶段

1. `ls` 浏览项目工作区，确认是新建还是在已有产物上迭代
2. 需要多个文件时，先写骨架再填内容，不要一次憋一个巨型文件
3. HTML 里 **不要写任何外链**：不引 CDN、不引 Google Fonts、不引外站图片
   - 图标用 emoji 或内联 SVG
   - 字体用系统字体栈：`system-ui, -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif`
4. 数字/代码用等宽：`ui-monospace, "Cascadia Code", Consolas, monospace`
5. 中文界面要注意：字号不要小于 12px，行高给到 1.6 以上

## 三、验证阶段（不可跳过）

写完必须实际执行验证，不能"看起来对"就交：

```bash
# JS 语法
node --check app.js

# Python 语法
python -m py_compile main.py

# 起静态服务并确认能访问
python -m http.server 8899 &   # 或 npx serve
curl -s http://127.0.0.1:8899/index.html | head -20
```

验证结论要写进最终汇报：**你实际跑了什么命令、看到什么结果**。

如果验证失败：修好再交，不要带着已知错误交付。

## 四、交付汇报格式

```markdown
## 交付内容
- `index.html` — 主程序（N 行）
- `README.md` — 使用说明

## 实际验证
- `node --check`：通过
- 起服务 curl：返回 200，标题正确
- 外部资源引用：0 个

## 已知限制
- xxx 暂不支持（原因）
```