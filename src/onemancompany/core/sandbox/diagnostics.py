"""区分「沙箱挡住了」与「沙箱坏了」——两类失败必须分开判。

对照 DSH 的 ``packages/sandbox/sandbox/src/diagnostics.ts``。

为什么这件事值得单开一个模块：一次失败的子进程同时可能是三种情况——

1. **命令真的失败了**（编译报错、测试不过）→ 原样返回给模型
2. **沙箱挡住了**（想写工作区外）→ 约束正常工作，返回拒绝标记 + 升级提示
3. **runner 自己挂了**（令牌建不出来、runner 可执行文件缺失）→ 基础设施故障，
   必须报 ``SANDBOX_UNAVAILABLE``，绝不能让模型误以为是自己的命令写错了

把 2 和 3 搞混的后果是双向的：把拒绝当故障会让人去「修」一个正常的沙箱；
把故障当拒绝会让模型以为自己越权了，于是乖乖放弃一个本该能做的操作。

判定顺序**必须是 3 → 2**：runner 挂了意味着命令根本没跑，此时 stderr 里出现
再多 ``access is denied`` 也毫无意义。
"""

from __future__ import annotations

from dataclasses import dataclass

from onemancompany.core.sandbox.contract import (
    RunnerFailureRule,
    SandboxEnforcement,
    SandboxMode,
)

__all__ = [
    "DENIAL_SIGNATURES",
    "RUNNER_FAILURE_RULES",
    "RunnerFailureMatch",
    "classify_runner_failure",
    "is_runner_spawn_failure",
    "matches_signature",
]


# ---------------------------------------------------------------------------
# 各后端的拒绝方言
#
# 每个后端的内核在用不同的话术拒绝同一次写入。消费方只能拿**当前后端**的方言
# 去匹配，不能取并集——并集会声称某个后端根本不产生的拒绝，从而把一个普通的
# 命令失败误判成「被沙箱拦了」。
#
# 来源：DSH ``sandbox-local/src/index.ts`` 的 ``DENIAL_SIGNATURES``。
# ---------------------------------------------------------------------------

DENIAL_SIGNATURES: dict[str, tuple[str, ...]] = {
    # bwrap 的只读 bind 报的是 EROFS
    "bwrap": ("read-only file system",),
    # Landlock 报 EACCES
    "landlock": ("permission denied",),
    # Seatbelt 报 EPERM
    "seatbelt": ("operation not permitted",),
    # Windows 上话术最杂，而且**跟系统语言走**：
    #   cmd（zh-CN）      → "拒绝访问。"
    #   pwsh（zh-CN）     → "对路径“...”的访问被拒绝。"
    #   pwsh/.NET（en）   → "Access to the path '...' is denied."
    #   cmd（en）         → "Access is denied."
    #   Node EACCES       → "permission denied"; EPERM → "operation not permitted"
    #
    # 中文签名是必须的：这台机器是 zh-CN，cmd 打出来的就是「拒绝访问。」，
    # 只匹配英文会让每一次正常的沙箱拦截都被判成「普通命令失败」——
    # 模型于是以为是自己命令写错了，而不会去申请提升权限。
    "windows-acl": (
        "access is denied",
        "access to the path",
        "permission denied",
        "operation not permitted",
        "拒绝访问",
        "访问被拒绝",
    ),
    # 运维自定义 runner 的通用方言（bwrap 兼容脚本）
    "runner-command": ("read-only file system", "permission denied"),
}


#: Windows runner 的失败退出码。与 Landlock 的 125 刻意不同，便于日志区分。
WINDOWS_ACL_RUNNER_FAILURE_EXIT = 127

#: Landlock launcher 的失败退出码。
LANDLOCK_LAUNCHER_FAILURE_EXIT = 125


RUNNER_FAILURE_RULES: dict[str, tuple[RunnerFailureRule, ...]] = {
    # bwrap 的公开契约没有为失败保留专属退出码，只能靠签名
    "bwrap": (RunnerFailureRule(fatal_signatures=("bwrap: ",)),),
    # Landlock runner 用专属的退出码 125 + 致命诊断行；
    # 「partial enforcement」那行是通知不是故障，必须在致命匹配前按整行剔除
    "landlock": (
        RunnerFailureRule(
            fatal_signatures=("landlock-run: ",),
            allowed_exit_codes=(LANDLOCK_LAUNCHER_FAILURE_EXIT,),
            informational_lines=("landlock-run: partial enforcement (older Landlock ABI)",),
        ),
    ),
    # sandbox-exec 不发布 launcher 失败状态，同样只能靠签名
    "seatbelt": (RunnerFailureRule(fatal_signatures=("sandbox-exec: ",)),),
    # Windows runner 在每一条自身失败路径上都打印 "windows-acl-run: <detail>"
    # 并以 127 退出。退出码门控是必须的：被约束的命令自己也可能以 127 退出，
    # 甚至自己把这一行打到 stderr 上。
    "windows-acl": (
        RunnerFailureRule(
            fatal_signatures=("windows-acl-run: ",),
            allowed_exit_codes=(WINDOWS_ACL_RUNNER_FAILURE_EXIT,),
        ),
    ),
}


@dataclass(frozen=True)
class RunnerFailureMatch:
    """命中的那条致命 stderr 行——保留原文用作故障详情。"""

    detail: str


def classify_runner_failure(
    exit_code: int | None,
    stderr: str,
    rules: tuple[RunnerFailureRule, ...] | list[RunnerFailureRule],
) -> RunnerFailureMatch | None:
    """按后端的结构化规则判定「runner 在跑命令之前就挂了」。

    匹配顺序（与 DSH 逐条一致）：

    1. 退出码必须非零（``None`` 表示被信号杀掉，也不算 runner 失败）；
    2. 每条规则若声明了 ``allowed_exit_codes``，退出码必须命中其中之一；
    3. 按**大小写不敏感的整行相等**剔除 ``informational_lines``；
    4. 剩余行里做大小写不敏感的子串匹配 ``fatal_signatures``；
       空串/纯空白签名不参与匹配（防止规则配错导致全命中）。

    Args:
        exit_code: 子进程退出码；``None`` 表示被信号终止。
        stderr: 收集到的 stderr 全文，不做任何改写。
        rules: 当前这次包装携带的失败规则。

    Returns:
        命中的致命行，证据不足时返回 ``None``。
    """
    if exit_code is None or exit_code == 0:
        return None

    lines = stderr.replace("\r\n", "\n").replace("\r", "\n").split("\n")

    for rule in rules:
        if rule.allowed_exit_codes is not None and exit_code not in rule.allowed_exit_codes:
            continue

        informational = {line.lower() for line in rule.informational_lines}
        fatal = [sig.lower() for sig in rule.fatal_signatures if sig.strip()]

        for line in lines:
            lowered = line.lower()
            if lowered in informational:
                continue
            if any(sig in lowered for sig in fatal):
                return RunnerFailureMatch(detail=line)

    return None


def matches_signature(
    exit_code: int | None,
    stderr: str,
    signatures: tuple[str, ...] | list[str],
) -> bool:
    """这条非零退出是不是该后端的「拒绝方言」。

    只看子串、不分行——DSH 也是这么做的，因为不同后端的拒绝提示可能跨行，
    也常常夹着用户自己的输出。
    """
    if exit_code is None or exit_code == 0:
        return False
    lowered = stderr.lower()
    return any(sig.lower() in lowered for sig in signatures if sig.strip())


def is_runner_spawn_failure(
    error: BaseException | None,
    runner_program: str | None,
    workdir: str,
) -> bool:
    """这次 spawn 异常是不是「runner 可执行文件本身起不来」。

    这是 DSH ``isRunnerSpawnFailure`` 的 Python 对应物。JS 那边靠
    ``code``/``path``/``syscall`` 三个字段，Python 里对应 ``errno`` 和
    ``filename``，所以判定条件要按语言习惯重写，但**意图不变**：

    - 必须能独立确认 ``workdir`` 可用（否则 cwd 不存在也会报 ENOENT，
      那不是 runner 的问题）；
    - 必须是「解析不到可执行文件」或「没有执行权限」这两类；
    - 错误必须指向 **runner 程序本身**，不能是用户的命令。

    Args:
        error: 原始 spawn 异常。
        runner_program: provider 返回的 argv[0]，也就是建立约束的那个程序。
        workdir: 调用方拥有的工作目录，独立校验可用性。

    Returns:
        是否具备「runner 起不来」的证据。
    """
    import errno as _errno
    import os

    if not runner_program:
        return False
    if not os.path.isdir(workdir) or not os.access(workdir, os.X_OK):
        return False
    if not isinstance(error, OSError):
        return False
    if error.errno not in (_errno.ENOENT, _errno.EACCES):
        return False

    filename = getattr(error, "filename", None)
    if filename is None:
        # 没有 filename 时无法把责任归到 runner 头上，宁可当普通失败
        return False
    try:
        return os.path.normcase(os.path.abspath(str(filename))) == os.path.normcase(
            os.path.abspath(runner_program)
        )
    except (OSError, ValueError):
        return False
