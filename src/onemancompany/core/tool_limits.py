"""Tool result size limits — prevents context explosion from large outputs.

超大结果落盘并返回「首尾保留 + 定位信息」，而不是简单截断。

设计照搬 DeepSeek Harness 的 ``dsh-spill-policy``（MIT）：完整结果存到可寻址
的位置，模型看到的是**首尾各占一半预算**的预览，外加一条说明省略了多少、
全文在哪、怎么取回。

为什么不是只留头部：很多工具的**结论在末尾**。``bash`` 跑测试，失败信息在最后
几行；编译产物的汇总在结尾；退出状态也在最后。只截头部会让模型看到一堆热身
输出，却看不到它真正要的那一行，于是它只好再 read 一遍整份文件——白花一次
往返，还可能因为看不懂而重试原命令。

落盘失败一律降级为原样返回：工具调用本身是成功的，不能因为存不下副本就把
它变成错误，那会让模型去重试一个其实已经成功了的操作。
"""

from __future__ import annotations

import uuid
from pathlib import Path

from loguru import logger

# Per-tool result max before persisting to disk (chars)
DEFAULT_MAX_RESULT_SIZE = 30_000  # ~7.5K tokens

# Total preview budget when a result is persisted. Split evenly between head and tail.
PREVIEW_SIZE = 2000

# 预算小到这个程度就只留定位信息，不再切预览
_MIN_PREVIEW = 240

# "\n[... omitted ...]\n" 的长度，收敛时预留
_OMIT_MARKER = "\n[... omitted ...]\n"

# Max aggregate tool results per task execution
MAX_RESULTS_PER_TASK = 100_000


def _split_head_tail(text: str, budget: int) -> tuple[str, str]:
    """把 ``budget`` 字符尽量均分给首尾，并各自回退到换行边界。

    在行边界切分是为了不让模型看到半行——半行既难读，也容易让模型误以为
    输出被损坏。回退幅度受限，避免为了一个换行把预览缩得没有意义。
    """
    half = budget // 2
    if half <= 0:
        return "", ""

    head = text[:half]
    cut = head.rfind("\n")
    if cut >= half * 0.6:  # 换行不太靠前才回退，否则宁可切在中间
        head = head[:cut]

    tail = text[-half:]
    cut = tail.find("\n")
    if cut != -1 and cut <= half * 0.4:
        tail = tail[cut + 1:]

    return head, tail


def _omitted_slice(text: str, head: str, tail: str) -> str:
    """被省略的中间片段。head/tail 可能在换行处回退过，所以按实际长度算。"""
    start = len(head)
    end = len(text) - len(tail) if tail else len(text)
    return text[start:end]


def _persist_dir(project_dir: str) -> Path:
    if project_dir:
        return Path(project_dir) / "tool_results"

    from onemancompany.core.config import DATA_ROOT

    return DATA_ROOT / "tool_results"


def _build_notice(omitted_bytes: int, filepath: Path, total_lines: int) -> str:
    """省略提示。取回方式要写死写清，模型才知道下一步该干什么。"""
    return (
        f"(Omitted {omitted_bytes} bytes. {total_lines} lines total. "
        f"Full result stored at: {filepath}\n"
        f'Use read("{filepath}", offset=N, limit=M) to page through it, '
        f"or grep this path to search within it.)"
    )


def _render(result_text: str, filepath: Path, max_size: int) -> str:
    """在 ``max_size`` 内组装「首尾预览 + 提示」。提示优先，预览让路。"""
    total_lines = result_text.count("\n")
    budget = PREVIEW_SIZE

    for _ in range(4):
        head, tail = _split_head_tail(result_text, budget)
        omitted_bytes = len(_omitted_slice(result_text, head, tail).encode("utf-8"))
        notice = _build_notice(omitted_bytes, filepath, total_lines)

        used = len(head) + len(tail) + len(notice)
        if tail:
            used += len(_OMIT_MARKER)
        if used <= max_size:
            break
        # 收敛：把超出的部分从预览预算里扣掉
        budget = max(budget - (used - max_size) - len(_OMIT_MARKER), 0)
        if budget < _MIN_PREVIEW:
            budget = 0

    if not head and not tail:
        return notice

    parts = [head]
    if tail:
        parts.append(_OMIT_MARKER)
        parts.append(tail)
    parts.append("\n\n" + notice)
    return "".join(parts)


def maybe_persist_result(
    result_text: str,
    tool_name: str,
    project_dir: str = "",
    max_size: int = DEFAULT_MAX_RESULT_SIZE,
) -> str:
    """超限则落盘，返回「首尾预览 + 定位信息」。未超限原样返回。

    落盘失败时返回原文——工具调用本身是成功的，不能因为存不下副本就把它
    降级成错误。
    """
    if len(result_text) <= max_size:
        return result_text

    try:
        save_dir = _persist_dir(project_dir)
        save_dir.mkdir(parents=True, exist_ok=True)
        filepath = save_dir / f"{tool_name}_{uuid.uuid4().hex[:8]}.txt"
        filepath.write_text(result_text, encoding="utf-8")
    except OSError as exc:
        logger.warning(
            "[TOOL_LIMIT] 落盘失败，保留原文（{} 字符）: {}", len(result_text), exc
        )
        return result_text

    message = _render(result_text, filepath, max_size)

    logger.debug(
        "[TOOL_LIMIT] {} result persisted: {} → {} chars",
        tool_name,
        len(result_text),
        len(message),
    )
    return message
