"""分层持久记忆：用户长期偏好 / 系统约定 / 项目记忆。

设计目标：像主智能体那样，让所有员工在动手写代码之前先读到「用户是谁、
有哪些长期习惯、这个项目之前定过什么」。所有文件都落在 DATA_ROOT 之下，
Windows 上不会写进 C 盘用户目录。

三层记忆：
  1. user   —— 跨项目、跨会话的用户习惯（例：任何东西都不写 C 盘）
  2. system —— OMC 自身的工程纪律与约定
  3. project—— 按 project_id 存的单个项目约定 / 技术选型 / 历史决策

注入点：
  - agents/base.py      → LangChain 员工 system prompt（user + system）
  - core/vessel.py      → 所有执行器的 task context（user + system + project）
"""

from __future__ import annotations

import re
from pathlib import Path

from onemancompany.core.config import COMPANY_DIR

MEMORY_DIR = COMPANY_DIR / "memory"
USER_MEMORY_FILE = MEMORY_DIR / "用户偏好.md"
SYSTEM_MEMORY_FILE = MEMORY_DIR / "系统约定.md"

# ---------------------------------------------------------------------------
# 默认内容：用户已经明确说过的长期习惯，直接作为初始记忆。
# 用户可以在界面「设置 → 长期记忆」里随时改。
# ---------------------------------------------------------------------------

DEFAULT_USER_MEMORY = r"""# 用户长期偏好（所有项目、所有员工必须遵守）

以下是用户反复强调过的习惯。做任何事之前先对照一遍，违反这些约定等同于任务失败。

## 文件位置（最高优先级）
- 所有下载、缓存、依赖、中间文件和输出文件一律放在项目目录内，不要写进系统盘或用户主目录。
- 工具的默认缓存位置（如 `~/.cache`、用户 AppData、系统临时目录）要主动重定向到项目目录。
- 临时验证脚本、探针、对比产物放项目内的 `tmp/` 或 `market_probe/`，不要丢到系统临时目录。

## 语言与呈现
- 界面、过程、汇报、文档、README、代码注释、任务标题、验收标准一律使用用户指定的语言（默认简体中文）。
- 技术名词（API、JSON、Docker、React 等）和代码本身保持原文即可。
- 解释要直接、清楚，先给结论和可执行命令，不要绕圈子。

## 协作方式
- 用户习惯先诊断、再动手。说「不改代码」时就只做分析，不要擅自修改。
- 用户明确要求「不要重启服务」时，绝不手动重启；改前端静态文件即可刷新生效，改后端要提前说明。
- 交付要具体：给出文件路径、命令、验证结果，不要泛泛而谈。
"""

DEFAULT_SYSTEM_MEMORY = r"""# 系统约定（OMC 自身的工程纪律）

## 交付标准
- 产物必须落盘到当前项目迭代目录，不能只停留在对话里。
- 做完要给出验证证据：文件确实写入、能打开、关键内容正确。不要只说「已完成」。
- HTML 类产物默认做成单文件、零外链，用户双击就能打开。

## 代码质量
- 用增量修改（edit）而不是整文件重写；改完立刻做语法检查。
- 一次只改必要的文件，改动前先确认没有覆盖别人刚写的内容。
- 遇到工具失败先换方案，不要用相同参数反复重试。

## 数据与工具
- 所有路径使用项目内相对路径；发现任何会写系统盘或用户主目录的行为立即停下并报告。
- 读写文件只在项目目录和源码目录内进行，不访问无关的个人目录。
"""

DEFAULT_PROJECT_MEMORY = ""


def _safe_project_name(project_id: str) -> str:
    """把 project_id 转成安全的文件名，同时保持可读。"""
    name = re.sub(r"[^A-Za-z0-9_.-]+", "__", project_id.strip())
    return name or "unnamed"


def _read(path: Path, default: str = "") -> str:
    try:
        return path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return default
    except Exception:
        return default


_AUTO_MARKER_RE = re.compile(r"<!--\s*OMC:AUTO\s+(?:start|end)\s*-->\s*\n?")


def strip_auto_markers(text: str) -> str:
    """去掉自动记录区块的 HTML 注释标记 —— 它们只用于 file 层定位，注入 prompt 时是噪音。"""
    return _AUTO_MARKER_RE.sub("", text or "").strip()


def _ensure_files() -> None:
    """首次使用时落盘默认记忆，保证用户在界面上能看到并编辑。"""
    MEMORY_DIR.mkdir(parents=True, exist_ok=True)
    if not USER_MEMORY_FILE.exists():
        USER_MEMORY_FILE.write_text(DEFAULT_USER_MEMORY, encoding="utf-8")
    if not SYSTEM_MEMORY_FILE.exists():
        SYSTEM_MEMORY_FILE.write_text(DEFAULT_SYSTEM_MEMORY, encoding="utf-8")


def load_user_memory() -> str:
    _ensure_files()
    return strip_auto_markers(_read(USER_MEMORY_FILE, DEFAULT_USER_MEMORY))


def load_system_memory() -> str:
    _ensure_files()
    return strip_auto_markers(_read(SYSTEM_MEMORY_FILE, DEFAULT_SYSTEM_MEMORY))


def project_memory_path(project_id: str) -> Path:
    return MEMORY_DIR / "projects" / f"{_safe_project_name(project_id)}.md"


def resolve_project_memory_path(project_id: str | None) -> Path | None:
    """找到项目记忆的实际文件：优先完整 project_id，再回退到基础项目 ID。

    任务里的 project_id 通常带迭代后缀（slug/iter_001），但项目记忆应按项目
    维度延续——换新迭代时仍要读到上一轮定下的约定。
    """
    if not project_id:
        return None
    path = project_memory_path(project_id)
    if path.exists():
        return path
    base = str(project_id).split("/")[0]
    if base and base != project_id:
        base_path = project_memory_path(base)
        if base_path.exists():
            return base_path
    return None


def load_project_memory(project_id: str | None) -> str:
    path = resolve_project_memory_path(project_id)
    return strip_auto_markers(_read(path, "")) if path else ""


def save_memory(scope: str, content: str, project_id: str | None = None) -> Path:
    """保存某一层记忆，返回实际写入的文件路径。"""
    _ensure_files()
    if scope == "user":
        path = USER_MEMORY_FILE
    elif scope == "system":
        path = SYSTEM_MEMORY_FILE
    elif scope == "project":
        if not project_id:
            raise ValueError("项目记忆需要 project_id")
        path = project_memory_path(project_id)
    else:
        raise ValueError(f"未知的记忆层级: {scope}")

    path.parent.mkdir(parents=True, exist_ok=True)
    text = (content or "").strip()
    if not text:
        text = DEFAULT_PROJECT_MEMORY if scope == "project" else f"# {scope} memory\n"
    path.write_text(text + "\n", encoding="utf-8")
    return path


def list_project_memories() -> list[dict]:
    """列出已经写过记忆的项目，供界面下拉选择。"""
    projects_dir = MEMORY_DIR / "projects"
    result: list[dict] = []
    if not projects_dir.exists():
        return result
    for path in sorted(projects_dir.glob("*.md")):
        result.append(
            {
                "project_id": path.stem.replace("__", "/"),
                "file": str(path),
                "size": path.stat().st_size,
            }
        )
    return result


def build_global_memory_section() -> str:
    """给 LangChain 员工 system prompt 用的全局记忆段落。"""
    parts: list[str] = []
    user = load_user_memory()
    system = load_system_memory()
    if user:
        parts.append("## 用户长期偏好（必须遵守）\n" + user)
    if system:
        parts.append("## 系统约定（必须遵守）\n" + system)
    if not parts:
        return ""
    return (
        "\n\n## 持久记忆 —— 动手前先读\n"
        + "\n\n".join(parts)
        + "\n\n以上记忆优先级高于任务描述中的模糊表述；若任务要求与记忆冲突，先向 CEO 指出冲突再执行。"
    )


def build_memory_block(project_id: str | None = None) -> str:
    """给所有执行器的 task context 用的记忆段落（含项目记忆）。"""
    parts: list[str] = []
    global_section = build_global_memory_section()
    if global_section:
        parts.append(global_section.strip())

    project_memory = load_project_memory(project_id)
    if project_memory:
        actual = resolve_project_memory_path(project_id) or project_memory_path(project_id)
        parts.append(
            f"## 项目记忆（project_id: {project_id}）\n"
            + project_memory
            + f"\n\n项目记忆文件路径：{actual}（需要更多上下文时用 read() 读全文）"
        )
    if not parts:
        return ""
    return "[长期记忆]\n" + "\n\n".join(parts) + "\n[/长期记忆]"
