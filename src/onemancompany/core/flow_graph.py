"""流程图增强数据（flow_graph.json）。

与 task_tree.yaml 完全分离：task_tree 是任务执行的事实来源，本模块只保存
「给用户看的流程图」的生成式描述（节点标题、逻辑关系说明、阶段分组）。
打开已有项目时由 LLM 分析项目产物生成并落盘；之后直接读取缓存。
任务树或产物文件发生变化（员工写了新代码）时缓存自动过期，重新分析时
把新节点**增量合并**进已有数据，旧节点不丢失。空项目（无代码产物）跳过，
不生成、不画图。

数据文件位于项目迭代目录内：flow_graph.json
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

from loguru import logger

from onemancompany.core.config import ENCODING_UTF8

FLOW_GRAPH_FILENAME = "flow_graph.json"
FLOW_GRAPH_VERSION = 1


def flow_graph_path(project_dir: str | Path) -> Path:
    return Path(project_dir) / FLOW_GRAPH_FILENAME


def _signature(nodes: list[dict]) -> str:
    """任务树签名：节点 id + 描述 + 状态，用于判断缓存是否过期。"""
    raw = "\n".join(
        f"{n.get('id', '')}|{n.get('description_preview', '')[:200]}|{n.get('status', '')}"
        for n in sorted(nodes, key=lambda x: x.get("id", ""))
    )
    return hashlib.md5(raw.encode(ENCODING_UTF8)).hexdigest()[:12]


def artifacts_signature(artifacts: list[dict] | None) -> str:
    """产物签名：文件路径 + 内容摘要。

    员工写/改代码后内容必然变化，签名随之变化 → 缓存过期 → 流程图增量补图。
    空产物返回固定空串，避免"没有代码"的项目反复触发生成。
    """
    if not artifacts:
        return ""
    raw = "\n".join(
        f"{a.get('path', '')}|{hashlib.md5((a.get('content') or '').encode(ENCODING_UTF8)).hexdigest()}"
        for a in sorted(artifacts, key=lambda x: x.get("path", ""))
    )
    return hashlib.md5(raw.encode(ENCODING_UTF8)).hexdigest()[:12]


def load_flow_graph(project_dir: str | Path) -> dict | None:
    """读取已保存的流程图增强数据；不存在或损坏返回 None。"""
    path = flow_graph_path(project_dir)
    if not path.exists():
        return None
    try:
        data = json.loads(path.read_text(encoding=ENCODING_UTF8))
        if data.get("version") != FLOW_GRAPH_VERSION:
            return None
        return data
    except Exception as exc:
        logger.warning("[flow_graph] 读取失败 {}: {}", path, exc)
        return None


def is_fresh(data: dict | None, nodes: list[dict], artifacts: list[dict] | None = None) -> bool:
    """缓存是否仍然有效：任务树未变 **且** 产物未变（代码更新要补图）。

    旧版本数据没有 artifact_signature 字段，视为过期，触发一次重新分析。
    """
    if not data or not data.get("enriched_at"):
        return False
    if data.get("signature") != _signature(nodes):
        return False
    if artifacts is not None and "artifact_signature" not in data:
        return False
    # 旧缓存没有架构数据（或架构是空的）→ 重算一次，让「项目架构」视图可用
    if artifacts is not None:
        arch = data.get("architecture") or {}
        if not isinstance(arch, dict) or not isinstance(arch.get("files"), dict) or not arch["files"]:
            return False
        cg = data.get("call_graph")
        if not isinstance(cg, dict):
            return False
    if artifacts is not None:
        return data.get("artifact_signature") == artifacts_signature(artifacts)
    return True


def merge_flow_graph(old: dict | None, new: dict, valid_ids: set[str] | None = None) -> dict:
    """增量合并：保留旧节点展示信息，用新结果覆盖/新增节点。

    代码更新后 LLM 可能只完整返回部分节点；直接替换会把旧节点信息抹掉。
    合并后旧节点仍在图上，新节点补进来，逻辑摘要取新值（空则保留旧值）。
    valid_ids 用于剔除任务树里已删除的旧节点，避免图上留下幽灵节点。
    """
    merged_nodes = dict((old or {}).get("nodes") or {})
    if valid_ids is not None:
        merged_nodes = {k: v for k, v in merged_nodes.items() if k in valid_ids}
    merged_nodes.update(new.get("nodes") or {})
    logic = new.get("logic_summary") or (old or {}).get("logic_summary", "")
    architecture = new.get("architecture") or (old or {}).get("architecture") or {}
    call_graph = new.get("call_graph") or (old or {}).get("call_graph") or {}
    return {
        "version": FLOW_GRAPH_VERSION,
        "signature": new.get("signature", ""),
        "artifact_signature": new.get("artifact_signature", (old or {}).get("artifact_signature", "")),
        "enriched_at": new.get("enriched_at") or (old or {}).get("enriched_at", ""),
        "logic_summary": logic,
        "architecture": architecture,
        "call_graph": call_graph,
        "nodes": merged_nodes,
    }


def save_flow_graph(
    project_dir: str | Path,
    nodes: list[dict],
    enriched: dict[str, dict],
    *,
    logic_summary: str = "",
    artifact_signature: str = "",
    architecture: dict | None = None,
    call_graph: dict | None = None,
) -> dict:
    """原子写入增强数据。enriched: {node_id: {title, summary, phase}}。"""
    path = flow_graph_path(project_dir)
    path.parent.mkdir(parents=True, exist_ok=True)
    data = {
        "version": FLOW_GRAPH_VERSION,
        "signature": _signature(nodes),
        "artifact_signature": artifact_signature,
        "enriched_at": __import__("datetime").datetime.now().isoformat(),
        "logic_summary": logic_summary,
        "architecture": architecture or {},
        "call_graph": call_graph or {},
        "nodes": enriched,
    }
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding=ENCODING_UTF8)
    tmp.replace(path)
    logger.info("[flow_graph] 已保存 {} ({} 节点)", path.name, len(enriched))
    return data


_ARTIFACT_SKIP_DIRS = {
    "nodes", ".git", "__pycache__", "node_modules", ".venv", "venv",
    "dist", "build", "target", "vendor", ".next", ".nuxt", "coverage",
    ".pytest_cache", ".mypy_cache", ".idea", ".vscode", ".turbo",
}
_ARTIFACT_SKIP_SUFFIXES = {
    ".jsonl", ".log", ".tmp", ".png", ".jpg", ".jpeg", ".gif", ".webp",
    ".ico", ".pdf", ".zip", ".lock", ".map", ".min.js", ".min.css",
}
_ARTIFACT_SKIP_NAMES = {
    "task_tree.yaml", "iteration.yaml", "verification.json", FLOW_GRAPH_FILENAME,
    "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "poetry.lock", "uv.lock",
}
# 一上来就该被读的文件：项目说明、依赖清单、构建入口。它们决定了"这是个什么项目"。
_ARTIFACT_DOC_NAMES = {"readme.md", "readme_zh.md", "readme_en.md", "agents.md", "claude.md"}
_ARTIFACT_PRIORITY_NAMES = {
    "package.json", "pyproject.toml", "setup.py", "requirements.txt",
    "go.mod", "cargo.toml", "pom.xml", "build.gradle", "dockerfile",
    "docker-compose.yml", "makefile", "tsconfig.json", "vite.config.ts",
    "vite.config.js", "next.config.js", "config.yaml", "config.yml",
}
_ARTIFACT_ENTRY_STEMS = {
    "main", "index", "app", "server", "client", "cli", "__main__", "manage",
    "run", "start", "entry", "bootstrap", "wsgi", "asgi",
}
_ARTIFACT_CORE_DIRS = {"src", "lib", "app", "core", "server", "client", "api", "internal", "pkg"}
_LOW_VALUE_DIRS = {"test", "tests", "__tests__", "docs", "doc", "examples", "example", "migrations", "fixtures"}


def _artifact_priority(rel: Path) -> tuple:
    """越小越先读：说明/依赖 > 入口文件 > 核心目录源码 > 其它源码 > 测试文档。"""
    name = rel.name.lower()
    score = 50
    if name in _ARTIFACT_DOC_NAMES:
        score = -10
    elif name in _ARTIFACT_PRIORITY_NAMES:
        score = 0
    elif rel.stem.lower() in _ARTIFACT_ENTRY_STEMS:
        score = 10
    elif rel.parts and rel.parts[0].lower() in _ARTIFACT_CORE_DIRS:
        score = 20
    elif rel.suffix.lower() in {".py", ".ts", ".tsx", ".js", ".jsx", ".go", ".rs", ".java", ".kt", ".vue", ".svelte", ".rb", ".php", ".c", ".cpp", ".h"}:
        score = 30
    if any(part.lower() in _LOW_VALUE_DIRS for part in rel.parts[:-1]):
        score += 40
    return (score, len(rel.parts), str(rel).lower())


def collect_artifacts(
    project_dir: str | Path,
    *,
    limit: int = 60,
    max_chars: int = 1_200,
    max_total_chars: int = 120_000,
) -> list[dict]:
    """收集项目内的产物文件（跳过内部记账文件），供 LLM 理解项目逻辑。

    不是"按路径扫前 N 个"——那样在大仓库里会整段落在同一个目录，架构图只能
    看到冰山一角。这里先给候选文件打优先级（说明/依赖清单/入口/核心目录），
    再按优先级读到字数预算为止，并给总字数上限，避免一次请求撑爆上下文。
    """
    root = Path(project_dir)
    if not root.is_dir():
        return []

    candidates: list[tuple[tuple, Path, Path]] = []
    for p in root.rglob("*"):
        if not p.is_file():
            continue
        rel = p.relative_to(root)
        if any(part in _ARTIFACT_SKIP_DIRS for part in rel.parts):
            continue
        name_lower = p.name.lower()
        if name_lower in _ARTIFACT_SKIP_NAMES or rel.name.startswith("."):
            continue
        if any(name_lower.endswith(suffix) for suffix in _ARTIFACT_SKIP_SUFFIXES):
            continue
        try:
            size = p.stat().st_size
        except OSError:
            continue
        if size <= 0 or size > 512 * 1024:
            continue
        candidates.append((_artifact_priority(rel), rel, p))

    candidates.sort(key=lambda item: item[0])

    results: list[dict] = []
    total_chars = 0
    for _, rel, p in candidates:
        if len(results) >= limit or total_chars >= max_total_chars:
            break
        try:
            text = p.read_text(encoding=ENCODING_UTF8, errors="replace")[:max_chars]
        except OSError:
            continue
        total_chars += len(text)
        results.append({"path": str(rel).replace("\\", "/"), "content": text})
    return results
