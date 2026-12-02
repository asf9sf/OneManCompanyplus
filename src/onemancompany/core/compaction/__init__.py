"""上下文压缩：让长跑节点的历史不再无限膨胀。

对外只有两个入口：

    config = load_config()                     # 读 config.yaml 的 compaction 段
    hook = build_pre_model_hook(...)           # 交给 create_react_agent

接进 ``create_react_agent(pre_model_hook=hook)`` 即可生效，其余全自动。
"""

from __future__ import annotations

from loguru import logger

from onemancompany.core.compaction.contract import (
    DEFAULT_CONTEXT_WINDOW,
    DEFAULT_HEADROOM_TOKENS,
    DEFAULT_MAX_PASSES,
    DEFAULT_MAX_SUMMARY_CHARS,
    DEFAULT_PRUNE_ENABLED,
    DEFAULT_PRUNE_HEAD_CHARS,
    DEFAULT_PRUNE_TAIL_CHARS,
    DEFAULT_PRUNE_THRESHOLD_CHARS,
    DEFAULT_RETAIN_TOKENS,
    DEFAULT_THRESHOLD_RATIO,
    CompactionConfig,
    CompactionResult,
    content_text,
    estimate_messages_tokens,
    estimate_tokens,
    message_tokens,
)
from onemancompany.core.compaction.engine import (
    build_pre_model_hook,
    compact_if_needed,
    has_checkpoint,
    reset_cache,
)

__all__ = [
    "CompactionConfig",
    "CompactionResult",
    "build_pre_model_hook",
    "compact_if_needed",
    "content_text",
    "estimate_messages_tokens",
    "estimate_tokens",
    "has_checkpoint",
    "load_config",
    "message_tokens",
    "reset_cache",
]


def _as_int(value, default: int, *, minimum: int = 1) -> int:
    try:
        parsed = int(value)
    except (TypeError, ValueError):
        return default
    return parsed if parsed >= minimum else default


def _as_ratio(value, default: float) -> float:
    try:
        parsed = float(value)
    except (TypeError, ValueError):
        return default
    return parsed if 0 < parsed <= 1 else default


def load_config() -> CompactionConfig:
    """从应用配置读压缩策略。任何读取失败都退回内置默认值。

    配置结构::

        compaction:
          enabled: true
          context_window: 128000
          threshold_ratio: 0.8
          headroom_tokens: 16384
          retain_tokens: 20000
    """
    defaults = CompactionConfig()
    try:
        from onemancompany.core.config import load_app_config

        cfg = load_app_config() or {}
        section = cfg.get("compaction") or {}
        if not isinstance(section, dict):
            return defaults

        prune = section.get("prune") or {}
        if not isinstance(prune, dict):
            prune = {}

        config = CompactionConfig(
            enabled=bool(section.get("enabled", defaults.enabled)),
            context_window=_as_int(
                section.get("context_window"), DEFAULT_CONTEXT_WINDOW
            ),
            threshold_ratio=_as_ratio(
                section.get("threshold_ratio"), DEFAULT_THRESHOLD_RATIO
            ),
            headroom_tokens=_as_int(
                section.get("headroom_tokens"),
                DEFAULT_HEADROOM_TOKENS,
                minimum=0,
            ),
            retain_tokens=_as_int(section.get("retain_tokens"), DEFAULT_RETAIN_TOKENS),
            max_summary_chars=_as_int(
                section.get("max_summary_chars"), DEFAULT_MAX_SUMMARY_CHARS
            ),
            max_passes=_as_int(
                section.get("max_passes"), DEFAULT_MAX_PASSES, minimum=1
            ),
            prune_enabled=bool(prune.get("enabled", DEFAULT_PRUNE_ENABLED)),
            prune_threshold_chars=_as_int(
                prune.get("threshold_chars"), DEFAULT_PRUNE_THRESHOLD_CHARS
            ),
            prune_head_chars=_as_int(
                prune.get("head_chars"), DEFAULT_PRUNE_HEAD_CHARS, minimum=0
            ),
            prune_tail_chars=_as_int(
                prune.get("tail_chars"), DEFAULT_PRUNE_TAIL_CHARS, minimum=0
            ),
        )
        config.validate()
        return config
    except Exception as exc:  # 配置坏了不能拖垮 agent
        logger.debug("[compaction] 读取配置失败，用默认值: {}", exc)
        return defaults
