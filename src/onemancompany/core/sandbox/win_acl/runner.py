"""Windows 约束 runner：``confine()`` 返回的 argv 前缀。

对照 DSH ``packages/sandbox/sandbox-windows-acl/src/runner.ts``。

它被当作**独立进程**启动，职责很窄：

1. 建 ``WRITE_RESTRICTED`` 受限令牌，限制列表带工作区/临时目录的写 SID
2. 用这个令牌 spawn 调用方的 argv，**继承调用方的 stdio**（字节直通，不缓冲）
3. 镜像子进程退出码
4. 退出时撤销临时授权（工作区 ACE 常驻，作为复用缓存）

稳定 argv 契约（seam 负责拼，换原生实现也要保持这个形状）::

    [python, -m onemancompany.core.sandbox.win_acl.runner,
     '--workspace', <dir>, '--temp', <dir>,
     '--mode', <read-only|workspace-write>,
     ['--write-sid', <S-1-4-…>, '--temp-write-sid', <S-1-4-…>],
     '--', <argv...>]

失败契约：runner 自身的任何失败（参数错、目录不存在、令牌/授权/spawn 出错）
都往 stderr 打一行 ``windows-acl-run: <detail>`` 并以 **127** 退出。
seam 的 ``RUNNER_FAILURE_RULES`` 就匹配这个签名——子进程**永远不会**以
未约束的方式被启动。

一个容易忽略的点：``CreateProcessAsUserW`` 通常需要 ``SE_ASSIGNPRIMARYTOKEN``
特权，普通用户没有。但当令牌是**调用方自己主令牌的受限副本**时，这个特权
是豁免的——这正是本方案能在普通用户下工作的原因，也是不需要建沙箱账户、
不需要管理员权限的关键。
"""

from __future__ import annotations

import ctypes
import os
import sys
from ctypes import wintypes

__all__ = ["main"]

RUNNER_SIGNATURE = "windows-acl-run"
RUNNER_FAILURE_EXIT = 127


class RunnerFailure(Exception):
    """runner 自身失败——不是被约束命令的失败。"""


# ---------------------------------------------------------------------------
# Win32 绑定（进程创建部分）
# ---------------------------------------------------------------------------

_advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
_kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)


class STARTUPINFOW(ctypes.Structure):
    _fields_ = [
        ("cb", wintypes.DWORD),
        ("lpReserved", wintypes.LPWSTR),
        ("lpDesktop", wintypes.LPWSTR),
        ("lpTitle", wintypes.LPWSTR),
        ("dwX", wintypes.DWORD),
        ("dwY", wintypes.DWORD),
        ("dwXSize", wintypes.DWORD),
        ("dwYSize", wintypes.DWORD),
        ("dwXCountChars", wintypes.DWORD),
        ("dwYCountChars", wintypes.DWORD),
        ("dwFillAttribute", wintypes.DWORD),
        ("dwFlags", wintypes.DWORD),
        ("wShowWindow", wintypes.WORD),
        ("cbReserved2", wintypes.WORD),
        ("lpReserved2", ctypes.c_void_p),
        ("hStdInput", wintypes.HANDLE),
        ("hStdOutput", wintypes.HANDLE),
        ("hStdError", wintypes.HANDLE),
    ]


class PROCESS_INFORMATION(ctypes.Structure):
    _fields_ = [
        ("hProcess", wintypes.HANDLE),
        ("hThread", wintypes.HANDLE),
        ("dwProcessId", wintypes.DWORD),
        ("dwThreadId", wintypes.DWORD),
    ]


_advapi32.CreateProcessAsUserW.argtypes = [
    wintypes.HANDLE,
    wintypes.LPCWSTR,
    wintypes.LPWSTR,
    ctypes.c_void_p,
    ctypes.c_void_p,
    wintypes.BOOL,
    wintypes.DWORD,
    ctypes.c_void_p,
    wintypes.LPCWSTR,
    ctypes.POINTER(STARTUPINFOW),
    ctypes.POINTER(PROCESS_INFORMATION),
]
_advapi32.CreateProcessAsUserW.restype = wintypes.BOOL

_kernel32.GetStdHandle.argtypes = [wintypes.DWORD]
_kernel32.GetStdHandle.restype = wintypes.HANDLE
_kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
_kernel32.WaitForSingleObject.restype = wintypes.DWORD
_kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
_kernel32.GetExitCodeProcess.restype = wintypes.BOOL
_kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
_kernel32.CloseHandle.restype = wintypes.BOOL
_kernel32.SetConsoleCtrlHandler.argtypes = [ctypes.c_void_p, wintypes.BOOL]
_kernel32.SetConsoleCtrlHandler.restype = wintypes.BOOL

STD_INPUT_HANDLE = -10
STD_OUTPUT_HANDLE = -11
STD_ERROR_HANDLE = -12

STARTF_USESTDHANDLES = 0x00000100
INFINITE = 0xFFFFFFFF
CREATE_UNICODE_ENVIRONMENT = 0x00000400


# ---------------------------------------------------------------------------
# 参数解析
# ---------------------------------------------------------------------------


class ParsedArgs:
    __slots__ = ("workspace", "temp", "mode", "write_sid", "temp_write_sid", "command", "args")

    def __init__(self) -> None:
        self.workspace: str | None = None
        self.temp: str | None = None
        self.mode: str | None = None
        self.write_sid: str | None = None
        self.temp_write_sid: str | None = None
        self.command: str | None = None
        self.args: list[str] = []


def _parse_args(raw: list[str]) -> ParsedArgs:
    parsed = ParsedArgs()
    index = 0
    while index < len(raw):
        token = raw[index]
        if token == "--":
            index += 1
            break
        index += 1
        if index >= len(raw):
            raise RunnerFailure(f"缺少 {token} 的取值")
        value = raw[index]
        index += 1
        if token == "--workspace":
            parsed.workspace = value
        elif token == "--temp":
            parsed.temp = value
        elif token == "--mode":
            parsed.mode = value
        elif token == "--write-sid":
            parsed.write_sid = value
        elif token == "--temp-write-sid":
            parsed.temp_write_sid = value
        else:
            raise RunnerFailure(f"未知参数：{token}")

    if parsed.workspace is None:
        raise RunnerFailure("缺少 --workspace")
    if parsed.temp is None:
        raise RunnerFailure("缺少 --temp")
    if parsed.mode not in ("read-only", "workspace-write"):
        raise RunnerFailure(f"未知模式：{parsed.mode}")

    remaining = raw[index:]
    if not remaining:
        raise RunnerFailure("缺少 -- 之后的命令")
    parsed.command = remaining[0]
    parsed.args = remaining[1:]
    return parsed


def _require_directory(label: str, path: str) -> None:
    if not os.path.isdir(path):
        raise RunnerFailure(f"{label} 不是已存在的目录：{path}")


# ---------------------------------------------------------------------------
# 进程启动
# ---------------------------------------------------------------------------


def _spawn_with_token(
    token_handle: wintypes.HANDLE,
    command: str,
    args: list[str],
    cwd: str,
) -> int:
    """用受限令牌起子进程，继承本进程的 stdio，返回子进程退出码。"""
    startup = STARTUPINFOW()
    startup.cb = ctypes.sizeof(STARTUPINFOW)
    startup.dwFlags = STARTF_USESTDHANDLES
    startup.hStdInput = _kernel32.GetStdHandle(STD_INPUT_HANDLE)
    startup.hStdOutput = _kernel32.GetStdHandle(STD_OUTPUT_HANDLE)
    startup.hStdError = _kernel32.GetStdHandle(STD_ERROR_HANDLE)

    info = PROCESS_INFORMATION()

    # lpEnvironment 传 NULL：子进程继承本 runner 的环境块。
    # 显式传一个环境块在 CreateProcessAsUserW 上会报 ERROR_INVALID_PARAMETER
    # （DSH 也是实测之后才这么写的），所以 TMP/TEMP 的改写通过 os.environ
    # 在本进程完成，再由 NULL 继承下去。
    # 命令行必须可写缓冲（CreateProcessAsUserW 可能原地修改）。
    command_line = ctypes.create_unicode_buffer(_quote_command_line(command, args))

    ok = _advapi32.CreateProcessAsUserW(
        token_handle,
        None,
        command_line,
        None,
        None,
        True,  # bInheritHandles
        CREATE_UNICODE_ENVIRONMENT,
        None,  # lpEnvironment
        cwd,
        ctypes.byref(startup),
        ctypes.byref(info),
    )
    if not ok:
        code = ctypes.get_last_error()
        raise RunnerFailure(f"CreateProcessAsUserW 失败（Win32 {code}）：{ctypes.FormatError(code).strip()}")

    try:
        _kernel32.WaitForSingleObject(info.hProcess, INFINITE)
        exit_code = wintypes.DWORD(0)
        if not _kernel32.GetExitCodeProcess(info.hProcess, ctypes.byref(exit_code)):
            code = ctypes.get_last_error()
            raise RunnerFailure(f"GetExitCodeProcess 失败（Win32 {code}）")
        return int(exit_code.value)
    finally:
        if info.hProcess:
            _kernel32.CloseHandle(info.hProcess)
        if info.hThread:
            _kernel32.CloseHandle(info.hThread)


def _quote_command_line(command: str, args: list[str]) -> str:
    """按 Windows 命令行规则拼一个可被 CreateProcessAsUserW 解析的字符串。

    MSVC 运行时那套反斜杠/引号规则，和 ``subprocess.list2cmdline`` 一致，
    直接复用它的实现避免自己写错。
    """
    import subprocess

    return subprocess.list2cmdline([command, *args])


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------


def run(raw_args: list[str]) -> int:
    parsed = _parse_args(raw_args)

    assert parsed.workspace is not None and parsed.temp is not None and parsed.mode is not None
    assert parsed.command is not None

    # 两种模式都校验两个目录：provider 传了假根必须在这里大声失败，
    # 而不是等到子进程跑到一半。
    _require_directory("--workspace", parsed.workspace)
    _require_directory("--temp", parsed.temp)

    seam_managed = parsed.write_sid is not None or parsed.temp_write_sid is not None
    if parsed.mode == "read-only" and seam_managed:
        raise RunnerFailure("read-only 不接受 --write-sid / --temp-write-sid")
    if parsed.mode == "workspace-write" and (parsed.write_sid is None) != (parsed.temp_write_sid is None):
        raise RunnerFailure("workspace-write 必须同时提供 --write-sid 和 --temp-write-sid")

    from onemancompany.core.sandbox.win_acl.acl import grant_write, revoke_write
    from onemancompany.core.sandbox.win_acl.token import (
        LOW_INTEGRITY_SID,
        create_restricted_token,
        sid_from_string,
    )

    workspace = os.path.realpath(parsed.workspace)
    temp_dir = os.path.realpath(parsed.temp)

    if parsed.mode == "workspace-write":
        from onemancompany.core.sandbox.win_acl.workspace_sid import (
            temp_write_sid,
            workspace_write_sid,
        )

        expected_ws = workspace_write_sid(workspace)
        expected_tmp = temp_write_sid(temp_dir)
        if parsed.write_sid and parsed.write_sid != expected_ws:
            raise RunnerFailure(
                f"--write-sid 与工作区不匹配：给了 {parsed.write_sid}，"
                f"{workspace} 应派生 {expected_ws}"
            )
        if parsed.temp_write_sid and parsed.temp_write_sid != expected_tmp:
            raise RunnerFailure(
                f"--temp-write-sid 与临时目录不匹配：给了 {parsed.temp_write_sid}，"
                f"{temp_dir} 应派生 {expected_tmp}"
            )

    # 本进程忽略自己的 CTRL+C：被约束子进程（同一控制台）继续处理自己的，
    # runner 必须活到撤销授权并镜像退出码。
    _kernel32.SetConsoleCtrlHandler(None, True)

    owned_sids: list[ctypes.c_void_p] = []
    temp_capability: ctypes.c_void_p | None = None
    owns_grants = False

    try:
        low_label = sid_from_string(LOW_INTEGRITY_SID)
        owned_sids.append(low_label)
        world = sid_from_string("S-1-1-0")
        owned_sids.append(world)

        write_sids: list[ctypes.c_void_p] = []
        if parsed.mode == "workspace-write":
            ws_cap = sid_from_string(parsed.write_sid or "")
            owned_sids.append(ws_cap)
            temp_cap = sid_from_string(parsed.temp_write_sid or "")
            owned_sids.append(temp_cap)
            temp_capability = temp_cap
            write_sids = [ws_cap, temp_cap]

            # seam 已经把 ACE 物化好了（传了 --write-sid/--temp-write-sid），
            # 这里不再重复授权——重复 apply 会让安全描述符重新传播整棵树。
            # 只有独立调用（无 agent 场景）才由 runner 自己授权 + 自己撤销。
            if not seam_managed:
                grant_write(workspace, ws_cap, low_label, world)
                grant_write(temp_dir, temp_cap, low_label, world)
                owns_grants = True

            # 子进程的 TMP/TEMP 指向私有临时目录（lpEnvironment=NULL 会继承这里）
            os.environ["TMP"] = temp_dir
            os.environ["TEMP"] = temp_dir

        with create_restricted_token(mode=parsed.mode, write_sids=write_sids) as token:
            return _spawn_with_token(token.handle, parsed.command, parsed.args, workspace)

    finally:
        # 临时授权可回收；工作区授权常驻（复用缓存）。
        # 只撤销自己授的——seam 自己管它的 ACE，runner 别去动。
        if owns_grants and temp_capability is not None:
            try:
                revoke_write(temp_dir, temp_capability)
            except Exception as exc:  # 清理失败不该盖住真实退出码
                sys.stderr.write(f"{RUNNER_SIGNATURE}: revoke temp grant failed: {exc}\n")
        for sid in owned_sids:
            if sid and sid.value:
                _kernel32.LocalFree(sid)


def main(raw_args: list[str] | None = None) -> int:
    """入口。任何 runner 侧失败都打签名行并以 127 退出。"""
    # runner 是中间进程，它的 stderr 会原样流回调用方（也就是流给模型看）。
    # 框架的日志行混在里面会把命令的真实输出淹掉，还可能让 denied 判定
    # 误把这些行当成命令输出。runner 自身的失败已经由
    # "windows-acl-run: ..." 这一行结构化报告，所以这里整体静音。
    try:
        from loguru import logger

        logger.remove()
    except Exception:  # pragma: no cover - loguru 缺失也不能影响功能
        pass

    argv = list(sys.argv[1:] if raw_args is None else raw_args)
    try:
        return run(argv)
    except RunnerFailure as exc:
        sys.stderr.write(f"{RUNNER_SIGNATURE}: {exc}\n")
        return RUNNER_FAILURE_EXIT
    except Exception as exc:  # 兜底：任何意料之外都不得放行未约束执行
        sys.stderr.write(f"{RUNNER_SIGNATURE}: unexpected failure: {exc!r}\n")
        return RUNNER_FAILURE_EXIT


if __name__ == "__main__":
    sys.exit(main())
