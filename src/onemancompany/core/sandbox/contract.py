"""进程沙盒接缝（sandbox seam）——只定义词汇与约定，不绑定任何后端。

对照 DeepSeek Harness 的 ``@deepseek-ai/dsh-sandbox``
（``packages/sandbox/sandbox/src/index.ts``）：那边的 seam 只持有
``ctx.sandbox`` 服务契约 + 共享的约束词汇，依赖里连一个后端都没有。

设计要点（逐条对齐 DSH）：

1. **只管文件系统效果**。``SandboxMode`` 三档描述的是「这个进程能写哪里」，
   不声称覆盖网络、进程可见性、syscall、设备、凭据。这是本接缝的边界，
   也是它做不了的事——不要指望它挡住 ``curl``。
2. **策略随每次调用携带**，不固定在 provider 上。两个消费方可以在同一时刻
   用不同策略约束（bash 只读，而某个子 agent 需要写自己的状态目录），
   而且「被批准的升级重试」本身就是一次带更宽策略的新调用。
3. **失败关闭**。没有可用后端时抛 :class:`SandboxUnavailableError`，
   绝不静默放行。DSH 源码注释原话：``silent unconfined passthrough is forbidden``。
4. **拒绝 ≠ 坏掉**。``denialSignatures`` 是「后端真的挡住了」的证据，
   ``runnerFailureRules`` 是「跑都没跑起来」的证据。两者必须分开，
   否则会把沙箱正常工作误报成故障，或者反过来把故障当成拦截。

与 DSH 的差异（Python / OMC 侧不得不做的适配）：

- DSH 的 ``SessionId`` 是 branded 类型，这里退化成 ``str``：OMC 的会话身份是
  ``(project_dir, employee_id)`` 组合，用 ``session_id`` 一个字符串承载。
- DSH 用 Cordis 的 ``Service`` 做依赖注入，这里用模块级单例 + 显式传入，
  不引入框架。
"""

from __future__ import annotations

import enum
from dataclasses import dataclass, field
from typing import Protocol, Sequence, runtime_checkable

__all__ = [
    "CONFINED_MODES",
    "ConfinedArgv",
    "RunnerFailureRule",
    "SandboxEnforcement",
    "SandboxExecutionPolicy",
    "SandboxMode",
    "SandboxPolicy",
    "SandboxPreparationError",
    "SandboxProvider",
    "SandboxUnavailableError",
    "coerce_mode",
]


class SandboxMode(str, enum.Enum):
    """文件效果模式。

    - ``READ_ONLY``：只允许写 ``/dev/null`` 这类必需接收器。
    - ``WORKSPACE_WRITE``：另外允许写工作区根、显式附加根、后端定义的临时区。
    - ``DANGER_FULL_ACCESS``：绕过约束，消费方直接原始 spawn，不经过本接缝。

    取值用连字符（``"read-only"``）而不是下划线，是为了和配置文件、
    DSH 的事件载荷保持同一套字面量，跨系统对账时不用翻译。
    """

    READ_ONLY = "read-only"
    WORKSPACE_WRITE = "workspace-write"
    DANGER_FULL_ACCESS = "danger-full-access"


#: 会真的被约束的模式——``SandboxPolicy`` 只允许携带这两个。
CONFINED_MODES: tuple[SandboxMode, ...] = (
    SandboxMode.READ_ONLY,
    SandboxMode.WORKSPACE_WRITE,
)


class SandboxEnforcement(str, enum.Enum):
    """后端实际达到的约束完整度。

    ``PARTIAL`` 表示当前后端或较旧的内核 ABI 管不全该模式承诺的所有文件效果。
    要求绝对边界的消费方**必须**把 ``partial`` 拒之门外，不能当 ``full`` 用。

    Windows 上恒为 ``partial``：Everyone 的固有写 ACE 与硬链接这两个边界
    是 ACL 机制本身兜不住的（见 :mod:`onemancompany.core.sandbox.win_acl`）。
    """

    FULL = "full"
    PARTIAL = "partial"


@dataclass(frozen=True)
class RunnerFailureRule:
    """「runner 在跑命令之前就挂了」的结构化证据。

    匹配顺序（与 DSH 一致，别改）：

    1. 进程必须非零退出；给了 ``allowed_exit_codes`` 就还得命中其中之一。
    2. 按**大小写不敏感的整行相等**剔除 ``informational_lines``。
    3. 剩下每一行里做大小写不敏感的**子串**匹配 ``fatal_signatures``。

    退出码本身永远不足以证明 runner 失败——被约束的命令自己也可能以 127
    退出，甚至自己把签名打到 stderr 上。
    """

    fatal_signatures: tuple[str, ...]
    allowed_exit_codes: tuple[int, ...] | None = None
    informational_lines: tuple[str, ...] = ()


@dataclass(frozen=True)
class SandboxExecutionPolicy:
    """为**一次**能力调用解析出来的完整文件效果策略。

    ``workspace_root`` 在不消费它的模式下也照样携带，这样调用方可以在选择
    执行路径之前只解析一次策略。
    """

    mode: SandboxMode
    workspace_root: str
    #: ``workspace-write`` 下额外可写的绝对目录。每次调用都要重新校验：
    #: 不存在、不是目录、或是符号链接一律拒绝（与 DSH 的 enforcing host 一致）。
    additional_writable_roots: tuple[str, ...] = ()
    #: 调用方会话的身份。后端按它维护每会话状态——Windows 后端给每个
    #: 「会话 × 工作区」对一个随机私有临时目录和独立 SID，而工作区 SID
    #: 与常驻授权是按工作区共享的。无会话身份时退化为按调用维护。
    session_id: str = ""

    def __post_init__(self) -> None:
        if not isinstance(self.mode, SandboxMode):
            object.__setattr__(self, "mode", coerce_mode(self.mode))
        if not self.workspace_root:
            raise ValueError("SandboxExecutionPolicy.workspace_root 不能为空")

    @property
    def confined(self) -> bool:
        """是否需要真的套约束。"""
        return self.mode is not SandboxMode.DANGER_FULL_ACCESS


@dataclass(frozen=True)
class SandboxPolicy(SandboxExecutionPolicy):
    """交给约束后端的策略子集——``mode`` 收紧到两个受约束模式。

    ``danger-full-access`` 不该走到这里：消费方在调用 :meth:`SandboxProvider.confine`
    之前就应该直接原始 spawn。真传进来了也当错误处理，不做「帮你降级」。
    """

    def __post_init__(self) -> None:
        super().__post_init__()
        if self.mode is SandboxMode.DANGER_FULL_ACCESS:
            raise ValueError(
                "SandboxPolicy 不接受 danger-full-access：该模式应绕过 confine 直接 spawn"
            )


@dataclass(frozen=True)
class ConfinedArgv:
    """``confine()`` 的返回值：拿这个 argv 去 spawn，而不是调用方自己的。"""

    #: 被包装后的 argv（runner、profile、分隔符，然后是调用方原 argv）。
    argv: tuple[str, ...]
    #: 选中的后端为该策略达到的约束完整度。
    enforcement: SandboxEnforcement
    #: 该后端拒绝一次文件效果时 stderr 上的**方言**。消费方只匹配这一个
    #: 后端的签名，不要取所有后端的并集——并集会声称某后端根本不产生的拒绝。
    denial_signatures: tuple[str, ...]
    #: runner 失败证据规则。检查顺序：先 runner 失败（命令没跑），
    #: 再拒绝（约束生效了）。顺序反了会把「沙箱正常工作」记成故障。
    runner_failure_rules: tuple[RunnerFailureRule, ...] = field(default_factory=tuple)


class SandboxError(Exception):
    """沙盒相关错误的基类。"""

    code: str = "SANDBOX_ERROR"


class SandboxUnavailableError(SandboxError):
    """请求了受约束模式，但本机没有可用后端。

    失败关闭：命令不会以未约束的方式执行。
    """

    code = "SANDBOX_UNAVAILABLE"

    def __init__(self, mode: SandboxMode | str, detail: str = "") -> None:
        mode_text = mode.value if isinstance(mode, SandboxMode) else str(mode)
        message = (
            f'请求了沙盒模式 "{mode_text}"，但本机没有可用的沙盒后端；'
            "拒绝以未约束的方式执行该命令。"
            "Windows 上需要受限令牌 runner 能启动，Linux 上需要 bubblewrap 或 "
            "支持 Landlock 的内核，macOS 上需要 sandbox-exec 可用；"
            "否则请把消费方切到 danger-full-access。"
        )
        if detail:
            message += f" Runner failure: {detail}"
        super().__init__(message)
        self.mode = mode_text
        self.detail = detail


class SandboxPreparationError(SandboxError):
    """受约束模式的主机准备工作失败（ACL 授权、私有临时目录等）。

    provider 在抛出前会回滚已经准备好的主机状态，命令一次都不会跑。
    """

    def __init__(self, message: str, code: str = "SANDBOX_PREPARATION_FAILED") -> None:
        super().__init__(message)
        self.code = code


@runtime_checkable
class SandboxProvider(Protocol):
    """进程沙盒服务契约。

    :meth:`confine` 必须返回**真正带约束**的 argv，或者在包装/执行阶段失败关闭；
    静默放行未约束的执行是被禁止的。
    """

    def confine(self, argv: Sequence[str], policy: SandboxPolicy) -> ConfinedArgv:
        """把 ``argv`` 包成在该策略下受约束的形式。

        Args:
            argv: 调用方马上要 spawn 的**精确 argv**（程序 + 参数），
                **不是 shell 字符串**。shell 形态的消费方传
                ``["bash", "-c", command]``。
            policy: 本次执行的文件效果策略，随调用携带。

        Returns:
            应该拿去 spawn 的 argv，以及选中后端达到的约束完整度。

        Raises:
            SandboxUnavailableError: 本机没有可用后端。
            SandboxPreparationError: 主机准备失败且已回滚。
        """
        ...


def coerce_mode(value: "SandboxMode | str") -> SandboxMode:
    """把字符串转成 :class:`SandboxMode`，非法值直接抛。

    配置错误要显式失败，不要「猜一个最宽松的」。DSH 在插件加载阶段就拒绝
    不在封闭词汇里的 mode，这里在解析策略时拒绝。
    """
    if isinstance(value, SandboxMode):
        return value
    try:
        return SandboxMode(str(value).strip().lower())
    except ValueError as exc:
        legal = ", ".join(m.value for m in SandboxMode)
        raise ValueError(f"未知的沙盒模式 {value!r}；合法取值：{legal}") from exc
