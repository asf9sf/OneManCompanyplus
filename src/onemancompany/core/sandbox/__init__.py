"""进程沙盒子系统。

分层与 DSH 一致——**定义、实现、消费方三者解耦**：

    contract.py     词汇与约定（对应 @deepseek-ai/dsh-sandbox）
    diagnostics.py  拒绝 / runner failure 的判定（对应 src/diagnostics.ts）
    policy.py       按会话模式，事件日志即存储（对应 dsh-sandbox-policy）
    local.py        平台后端链（对应 @deepseek-ai/dsh-sandbox-local）
    win_acl/        Windows 受限令牌后端（对应 dsh-sandbox-windows-acl）

消费方只有一处：``agents/common_tools.py`` 的 ``bash()``。它拿到
:meth:`SandboxProvider.confine` 返回的 argv 直接 spawn，不需要知道底层是
bwrap 还是受限令牌。

换掉实现 = 换掉 provider，消费方代码一行都不用动。
"""

from __future__ import annotations

from onemancompany.core.sandbox.contract import (
    CONFINED_MODES,
    ConfinedArgv,
    RunnerFailureRule,
    SandboxEnforcement,
    SandboxExecutionPolicy,
    SandboxMode,
    SandboxPolicy,
    SandboxPreparationError,
    SandboxProvider,
    SandboxUnavailableError,
    coerce_mode,
)
from onemancompany.core.sandbox.diagnostics import (
    DENIAL_SIGNATURES,
    RUNNER_FAILURE_RULES,
    RunnerFailureMatch,
    classify_runner_failure,
    is_runner_spawn_failure,
    matches_signature,
)
from onemancompany.core.sandbox.policy import (
    DEFAULT_MODE,
    EVENT_TYPE,
    SANDBOX_MODES,
    effective_mode,
    resolve_policy,
    set_mode,
)

__all__ = [
    "CONFINED_MODES",
    "ConfinedArgv",
    "DEFAULT_MODE",
    "DENIAL_SIGNATURES",
    "EVENT_TYPE",
    "RUNNER_FAILURE_RULES",
    "RunnerFailureMatch",
    "RunnerFailureRule",
    "SANDBOX_MODES",
    "SandboxEnforcement",
    "SandboxExecutionPolicy",
    "SandboxMode",
    "SandboxPolicy",
    "SandboxPreparationError",
    "SandboxProvider",
    "SandboxUnavailableError",
    "classify_runner_failure",
    "coerce_mode",
    "effective_mode",
    "is_runner_spawn_failure",
    "matches_signature",
    "resolve_policy",
    "set_mode",
]
