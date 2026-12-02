"""上下文压缩的词汇与度量。

照搬 DeepSeek Harness 的 ``dsh-compaction`` + ``dsh-token-meter`` 分工：
这里只定义「压什么、压到多少、压完算释放了多少」，具体摘要由
:mod:`onemancompany.core.compaction.engine` 做。

一个刻意的取舍：**不用 tiktoken**。它首次运行会把编码表下到用户目录，
而本项目的硬约束是不往 C 盘写任何东西；何况 DSH 自己也说预算是"估算值"。
用字符构成做的保守估算已经足够决定"该不该压"，压多少由切点决定。
"""

from __future__ import annotations

from dataclasses import dataclass, field

# 默认上下文窗口。模型没声明容量时用它兜底——宁可早压，不要等 provider 报错。
DEFAULT_CONTEXT_WINDOW = 128_000

# 触发压缩的位置：窗口的这个比例。
DEFAULT_THRESHOLD_RATIO = 0.8

# 给输出预留的余量。窗口里得留出模型说话的地方。
DEFAULT_HEADROOM_TOKENS = 16_384

# 压缩后逐字保留的近期对话预算。
DEFAULT_RETAIN_TOKENS = 20_000

# 摘要本身的上限（字符）。压出来的摘要比原文还长就没有意义了。
DEFAULT_MAX_SUMMARY_CHARS = 8_000

# 阈值低于这个数就没有压缩的余地了，属于配置错误而不是运行时状况。
_MIN_USEFUL_THRESHOLD = 1_000

# CJK 字符按 1 token/字估算；其余按 0.3。整体偏高估，属于安全方向。
_CJK_RANGES = (
    (0x4E00, 0x9FFF),   # 中日韩统一表意文字
    (0x3400, 0x4DBF),   # 扩展 A
    (0x3040, 0x30FF),   # 日文假名
    (0xAC00, 0xD7AF),   # 韩文
    (0x3000, 0x303F),   # CJK 标点
)


@dataclass
class CompactionConfig:
    """压缩策略。字段含义对齐 DSH 的 ``BasicCompactionConfig``。"""

    enabled: bool = True
    context_window: int = DEFAULT_CONTEXT_WINDOW
    threshold_ratio: float = DEFAULT_THRESHOLD_RATIO
    headroom_tokens: int = DEFAULT_HEADROOM_TOKENS
    retain_tokens: int = DEFAULT_RETAIN_TOKENS
    max_summary_chars: int = DEFAULT_MAX_SUMMARY_CHARS

    @property
    def threshold(self) -> int:
        """超过这个估算 token 数就该压缩了。

        DSH 的公式是 ``floor(min(W × ratio, W − O − headroom))``；我们这里把
        输出预留吸收进 headroom（调用方传的 headroom 已经是"留给输出的"），
        所以取两项里更保守的那个。
        """
        by_ratio = int(self.context_window * self.threshold_ratio)
        by_headroom = self.context_window - self.headroom_tokens
        return max(min(by_ratio, by_headroom), 1)

    @property
    def retain_budget(self) -> int:
        """近期逐字保留的预算，绝不能达到阈值本身，否则永远压不动。

        threshold < 2 时返回 0——这种情况下没有安全的保留余量，交给
        ``find_balanced_cut`` 判定为「不压」比硬留一条更安全。
        """
        half = self.threshold // 2
        if half <= 0:
            return 0
        return max(min(self.retain_tokens, half), 1)

    def validate(self) -> None:
        if self.context_window <= 0:
            raise ValueError("context_window 必须为正")
        if not 0 < self.threshold_ratio <= 1:
            raise ValueError("threshold_ratio 必须在 (0, 1] 内")
        if self.headroom_tokens < 0:
            raise ValueError("headroom_tokens 不能为负")
        if self.threshold < _MIN_USEFUL_THRESHOLD:
            raise ValueError(
                f"阈值只有 {self.threshold} token（窗口 {self.context_window}，"
                f"headroom {self.headroom_tokens}）——窗口太小或余量太大，"
                f"压缩无法有效工作"
            )
        if self.retain_tokens >= self.threshold:
            raise ValueError(
                f"retain_tokens({self.retain_tokens}) 必须小于阈值({self.threshold})"
            )


def estimate_tokens(text: str) -> int:
    """粗估 token 数。宁高不低——低估会导致压缩太晚，直接撞 provider 上限。"""
    if not text:
        return 0
    cjk = 0
    for ch in text:
        code = ord(ch)
        for lo, hi in _CJK_RANGES:
            if lo <= code <= hi:
                cjk += 1
                break
    other = len(text) - cjk
    return cjk + int(other * 0.3) + 1


def content_text(content: object) -> str:
    """把 LangChain 的 content 压成纯文本（可能是 str 或 block 列表）。"""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for block in content:
            if isinstance(block, str):
                parts.append(block)
            elif isinstance(block, dict):
                # 文本块取 text；图片块按固定价计入
                if block.get("type") == "text":
                    parts.append(str(block.get("text", "")))
                elif block.get("type") in ("image_url", "image"):
                    parts.append("[image]")
                else:
                    parts.append(str(block))
        return "".join(parts)
    return str(content or "")


def message_tokens(message: object) -> int:
    """单条消息的估算成本，含 tool_calls 的 JSON 开销。"""
    total = estimate_tokens(content_text(getattr(message, "content", "")))
    tool_calls = getattr(message, "tool_calls", None) or []
    for call in tool_calls:
        # 参数是模型生成的，必须计入
        total += estimate_tokens(str(call.get("args", ""))) if isinstance(call, dict) else 1
        total += 8
    # 角色与分隔符的固定开销
    return total + 4


def estimate_messages_tokens(messages: list) -> int:
    return sum(message_tokens(m) for m in messages)


@dataclass
class CompactionResult:
    """一次压缩的结果。字段对齐 DSH 的 ``CompactionResult``。"""

    compacted_messages: int
    retained_messages: int
    released_tokens: int
    summary_chars: int
    covered_upto: int  # 被摘要覆盖的原始消息条数（切点）
    from_cache: bool = False
    extra: dict = field(default_factory=dict)

    def as_event(self) -> dict:
        return {
            "compacted_messages": self.compacted_messages,
            "retained_messages": self.retained_messages,
            "released_tokens": self.released_tokens,
            "summary_chars": self.summary_chars,
            "covered_upto": self.covered_upto,
            "from_cache": self.from_cache,
        }
