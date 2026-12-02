"""受限令牌构造：``WRITE_RESTRICTED`` + capability SID + Low 完整性。

对照 DSH ``packages/sandbox/sandbox-windows-acl/src/token.ts``。
那边用 koffi 调 Win32，这里用 ctypes，API 序列和坑位完全一致。

DSH 源码开头的警告值得原样记住：**原始 POC 忽略所有 API 返回值，
于是静默地用完整令牌跑子进程**。所以这里每一次调用都检查，任何失败都抛，
绝不在「可能没约束」的状态下启动子进程。

整条链路上有五个坑，每一个都能让「看起来加了沙箱」实际什么都没加：

1. **伪句柄不可用**：``GetCurrentProcess()`` 返回的是伪句柄，
   不能直接喂给 ``OpenProcessToken`` 的某些路径。DSH 的做法是用真实 pid
   重新 OpenProcess。这里照做。
2. **保活组不能删**：受限列表里必须留着「登录 SID + Everyone」。
   删了之后早期 DLL 初始化会以 ``0xC0000142`` 直接死，CNG 也会挂
   （pwsh 报 ``0xE0434352``）。看起来「更严格」，实际连 shell 都起不来。
3. **默认 DACL 要补**：受限令牌原样继承用户的 default DACL，而那份 DACL
   里**没有任何 restricting SID**。于是新建匿名管道（子进程 stdio）时
   自己的 pass-2 检查就失败，表现为 spawn EPERM——所有带管道的孙进程全挂。
   必须在 default DACL 里合并一条 restricting SID 的 full-access ACE。
4. **不能加 Authenticated Users**：加了以后 WMI 命名空间安全检查会失败
   （``0x80041003``），CIM 完全不可用；而且 ``C:\\`` 根上 AU 的固有 ACE
   会让目录创建逃逸出去。
5. **不能加 INTERACTIVE / LOCAL**：宿主的 ``C:\\Users\\Public`` 树对
   INTERACTIVE 授了写权限，留着它就是一条现成的逃逸路径。
"""

from __future__ import annotations

import ctypes
import os
from ctypes import wintypes
from dataclasses import dataclass

from loguru import logger

__all__ = [
    "RestrictedToken",
    "create_restricted_token",
    "sid_from_string",
    "workspace_temp_grants",
]


# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------

TOKEN_QUERY = 0x0008
TOKEN_DUPLICATE = 0x0002
TOKEN_ADJUST_DEFAULT = 0x0080
TOKEN_ASSIGN_PRIMARY = 0x0001

PROCESS_QUERY_INFORMATION = 0x0400

#: 去掉令牌里所有特权（不只是禁用）
DISABLE_MAX_PRIVILEGE = 0x0001
#: 开启「写访问二次检查」——只有 restricting SID 交集允许的才放行
WRITE_RESTRICTED = 0x0008

TokenGroups = 2
TokenDefaultDacl = 6
TokenIntegrityLevel = 25

SE_GROUP_LOGON_ID = 0xC0000000
SE_GROUP_INTEGRITY = 0x00000020

WinWorldSid = 1

#: Low 完整性级别。低于 Medium 的进程写 Medium 对象一律被强制策略拦下。
LOW_INTEGRITY_SID = "S-1-16-4096"

ERROR_SUCCESS = 0
ERROR_INSUFFICIENT_BUFFER = 122

SECURITY_MAX_SID_SIZE = 68
SID_AND_ATTRIBUTES_SIZE = 16  # 8 字节指针 + 4 字节 DWORD + 4 字节对齐

#: ACE 访问掩码：Write + Delete，资源管理器里显示为「修改」
GRANT_MASK = 0x00120116

GRANT_ACCESS = 1
DENY_ACCESS = 3
REVOKE_ACCESS = 4

FILE_DELETE_CHILD = 0x0040
FILE_ALL_ACCESS = 0x001F01FF
CONTAINER_INHERIT_ACE = 0x02


# ---------------------------------------------------------------------------
# Win32 绑定
# ---------------------------------------------------------------------------

_advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
_kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)


class SID_AND_ATTRIBUTES(ctypes.Structure):
    _fields_ = [("Sid", ctypes.c_void_p), ("Attributes", wintypes.DWORD)]


class TRUSTEE_W(ctypes.Structure):
    _fields_ = [
        ("pMultipleTrustee", ctypes.c_void_p),
        ("MultipleTrusteeOperation", ctypes.c_int),
        ("TrusteeForm", ctypes.c_int),
        ("TrusteeType", ctypes.c_int),
        ("ptstrName", ctypes.c_void_p),
    ]


class EXPLICIT_ACCESS_W(ctypes.Structure):
    _fields_ = [
        ("grfAccessPermissions", wintypes.DWORD),
        ("grfAccessMode", ctypes.c_int),
        ("grfInheritance", wintypes.DWORD),
        ("Trustee", TRUSTEE_W),
    ]


_advapi32.OpenProcessToken.argtypes = [
    wintypes.HANDLE,
    wintypes.DWORD,
    ctypes.POINTER(wintypes.HANDLE),
]
_advapi32.OpenProcessToken.restype = wintypes.BOOL

_advapi32.GetTokenInformation.argtypes = [
    wintypes.HANDLE,
    ctypes.c_int,
    ctypes.c_void_p,
    wintypes.DWORD,
    ctypes.POINTER(wintypes.DWORD),
]
_advapi32.GetTokenInformation.restype = wintypes.BOOL

_advapi32.SetTokenInformation.argtypes = [
    wintypes.HANDLE,
    ctypes.c_int,
    ctypes.c_void_p,
    wintypes.DWORD,
]
_advapi32.SetTokenInformation.restype = wintypes.BOOL

_advapi32.CreateRestrictedToken.argtypes = [
    wintypes.HANDLE,
    wintypes.DWORD,
    wintypes.DWORD,
    ctypes.c_void_p,
    wintypes.DWORD,
    ctypes.c_void_p,
    wintypes.DWORD,
    ctypes.POINTER(SID_AND_ATTRIBUTES),
    ctypes.POINTER(wintypes.HANDLE),
]
_advapi32.CreateRestrictedToken.restype = wintypes.BOOL

_advapi32.CreateWellKnownSid.argtypes = [
    ctypes.c_int,
    ctypes.c_void_p,
    ctypes.c_void_p,
    ctypes.POINTER(wintypes.DWORD),
]
_advapi32.CreateWellKnownSid.restype = wintypes.BOOL

_advapi32.ConvertStringSidToSidW.argtypes = [wintypes.LPCWSTR, ctypes.POINTER(ctypes.c_void_p)]
_advapi32.ConvertStringSidToSidW.restype = wintypes.BOOL

_advapi32.GetLengthSid.argtypes = [ctypes.c_void_p]
_advapi32.GetLengthSid.restype = wintypes.DWORD

_advapi32.CopySid.argtypes = [wintypes.DWORD, ctypes.c_void_p, ctypes.c_void_p]
_advapi32.CopySid.restype = wintypes.BOOL

_advapi32.IsValidSid.argtypes = [ctypes.c_void_p]
_advapi32.IsValidSid.restype = wintypes.BOOL

_advapi32.SetEntriesInAclW.argtypes = [
    wintypes.ULONG,
    ctypes.POINTER(EXPLICIT_ACCESS_W),
    ctypes.c_void_p,
    ctypes.POINTER(ctypes.c_void_p),
]
_advapi32.SetEntriesInAclW.restype = wintypes.DWORD

_kernel32.GetCurrentProcess.restype = wintypes.HANDLE
_kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
_kernel32.OpenProcess.restype = wintypes.HANDLE
_kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
_kernel32.CloseHandle.restype = wintypes.BOOL
_kernel32.LocalFree.argtypes = [ctypes.c_void_p]
_kernel32.LocalFree.restype = ctypes.c_void_p
#: LMEM_FIXED | LMEM_ZEROINIT —— 返回可直接使用的地址
LPTR = 0x0040
_kernel32.LocalAlloc.argtypes = [wintypes.DWORD, ctypes.c_size_t]
_kernel32.LocalAlloc.restype = ctypes.c_void_p


class Win32Error(OSError):
    """带 API 名与精确 Win32 码的失败。构造上就是 fail-closed。"""

    def __init__(self, api: str, code: int, detail: str = "") -> None:
        text = ctypes.FormatError(code).strip() if code else "unknown"
        message = f"{api} 失败 (Win32 {code}: {text})"
        if detail:
            message += f" — {detail}"
        super().__init__(code, message)
        self.api = api
        self.win32_code = code
        self.detail = detail


def _last_error(api: str, detail: str = "") -> Win32Error:
    return Win32Error(api, ctypes.get_last_error(), detail)


def sid_from_string(sddl: str) -> ctypes.c_void_p:
    """``S-1-4-x-y`` / ``S-1-16-4096`` → LocalAlloc 出来的 SID 指针。

    调用方负责 ``LocalFree``（:class:`RestrictedToken` 统一在 close 时释放）。
    """
    out = ctypes.c_void_p()
    if not _advapi32.ConvertStringSidToSidW(sddl, ctypes.byref(out)):
        raise _last_error("ConvertStringSidToSidW", sddl)
    if not out.value:
        raise Win32Error("ConvertStringSidToSidW", 0, f"{sddl} 转出了空指针")
    if not _advapi32.IsValidSid(out):
        raise Win32Error("IsValidSid", ctypes.get_last_error(), sddl)
    return out


def _world_sid() -> ctypes.c_void_p:
    """Everyone（``S-1-1-0``）。

    必须走 ``ConvertStringSidToSidW``——它返回的是 ``LocalAlloc`` 内存，
    和 :class:`RestrictedToken.close` 里的 ``LocalFree`` 配对。

    **不要**用 ``CreateWellKnownSid`` + ``create_string_buffer`` 再 cast：
    那样拿到的是 Python 堆上的地址，对它调 ``LocalFree`` 会直接把进程堆写坏，
    表现为进程以 ``0xC0000374``（STATUS_HEAP_CORRUPTION）退出——
    命令明明跑对了，退出码却是崩溃码。
    """
    return sid_from_string("S-1-1-0")


# ---------------------------------------------------------------------------
# 令牌
# ---------------------------------------------------------------------------


@dataclass
class RestrictedToken:
    """受限令牌句柄，外加它引用的 SID 内存（统一释放）。

    作为 context manager 使用：退出时关句柄并释放所有 SID 分配。
    """

    handle: wintypes.HANDLE
    mode: str
    sids: list[ctypes.c_void_p]

    def close(self) -> None:
        if self.handle:
            _kernel32.CloseHandle(self.handle)
            self.handle = None  # type: ignore[assignment]
        for sid in self.sids:
            if sid and sid.value:
                _kernel32.LocalFree(sid)
        self.sids.clear()

    def __enter__(self) -> "RestrictedToken":
        return self

    def __exit__(self, *exc: object) -> None:
        self.close()


def _open_current_process_token() -> wintypes.HANDLE:
    """拿到当前进程令牌。

    走真实 pid 的 ``OpenProcess``，不用 ``GetCurrentProcess()`` 伪句柄
    （坑 1）。
    """
    pid = os.getpid()
    process = _kernel32.OpenProcess(PROCESS_QUERY_INFORMATION, False, pid)
    if not process:
        raise _last_error("OpenProcess", f"pid {pid}")
    try:
        token = wintypes.HANDLE()
        ok = _advapi32.OpenProcessToken(
            process,
            TOKEN_QUERY | TOKEN_DUPLICATE | TOKEN_ADJUST_DEFAULT | TOKEN_ASSIGN_PRIMARY,
            ctypes.byref(token),
        )
        if not ok:
            raise _last_error("OpenProcessToken", f"pid {pid}")
        if not token.value:
            raise Win32Error("OpenProcessToken", 0, "拿到了空令牌句柄")
        return token
    finally:
        _kernel32.CloseHandle(process)


def _find_logon_sid(token: wintypes.HANDLE) -> ctypes.c_void_p:
    """从令牌的组里找登录会话 SID（``S-1-5-5-x-y``，带 SE_GROUP_LOGON_ID）。

    受限令牌需要它才能进 WinSta0 桌面和其它按登录会话划分的对象。
    没有它的受限令牌连窗口站都进不去。
    """
    needed = wintypes.DWORD(0)
    _advapi32.GetTokenInformation(token, TokenGroups, None, 0, ctypes.byref(needed))
    if needed.value == 0:
        raise _last_error("GetTokenInformation", "TokenGroups 长度查询")
    if needed.value < 8:
        raise Win32Error(
            "GetTokenInformation", ctypes.get_last_error(), f"不可信的 TokenGroups 长度 {needed.value}"
        )

    buf = ctypes.create_string_buffer(needed.value)
    if not _advapi32.GetTokenInformation(token, TokenGroups, buf, needed.value, ctypes.byref(needed)):
        raise _last_error("GetTokenInformation", "TokenGroups")

    group_count = int.from_bytes(buf.raw[0:4], "little")
    for index in range(group_count):
        offset = 8 + index * SID_AND_ATTRIBUTES_SIZE
        sid_ptr = int.from_bytes(buf.raw[offset : offset + 8], "little")
        attributes = int.from_bytes(buf.raw[offset + 8 : offset + 12], "little")
        if not sid_ptr:
            continue
        if (attributes & SE_GROUP_LOGON_ID) != SE_GROUP_LOGON_ID:
            continue

        pid_sid = ctypes.c_void_p(sid_ptr)
        length = _advapi32.GetLengthSid(pid_sid)
        if length == 0:
            raise _last_error("GetLengthSid", f"登录 SID 第 {index} 组")

        # 必须用 LocalAlloc 分配：这个指针会被 RestrictedToken.close 里的
        # LocalFree 回收。用 create_string_buffer + cast 会得到 Python 堆地址，
        # LocalFree 它会破坏堆（0xC0000374），而且函数返回后 buffer 可能被 GC。
        addr = _kernel32.LocalAlloc(LPTR, length)
        if not addr:
            raise _last_error("LocalAlloc", f"登录 SID 第 {index} 组")
        if not _advapi32.CopySid(length, ctypes.c_void_p(addr), pid_sid):
            _kernel32.LocalFree(addr)
            raise _last_error("CopySid", f"登录 SID 第 {index} 组")
        return ctypes.c_void_p(addr)

    raise Win32Error(
        "FindLogonSid",
        0,
        f"在 {group_count} 个令牌组里没找到登录 SID——无法构造可用的受限令牌",
    )


def _set_default_dacl_grant(token: wintypes.HANDLE, sid: ctypes.c_void_p) -> None:
    """往令牌的默认 DACL 里并一条 ``sid`` 的完全访问 ACE（坑 3）。

    不做的后果：受限令牌新建匿名管道时，对象自己的 DACL 过不了 pass-2
    检查（ERROR_ACCESS_DENIED，Node/Python 里表现为 spawn EPERM），
    所有带管道 stdio 的孙进程全部起不来。

    注意这里合并的是 **restricting SID**，所以每个新对象的 DACL 能通过
    二次检查；而对象创建本身仍受父容器 DACL 约束——授权树外的文件依然建不出来。
    """
    needed = wintypes.DWORD(0)
    _advapi32.GetTokenInformation(token, TokenDefaultDacl, None, 0, ctypes.byref(needed))
    if needed.value == 0:
        raise _last_error("GetTokenInformation", "TokenDefaultDacl 长度查询")

    buf = ctypes.create_string_buffer(needed.value)
    if not _advapi32.GetTokenInformation(token, TokenDefaultDacl, buf, needed.value, ctypes.byref(needed)):
        raise _last_error("GetTokenInformation", "TokenDefaultDacl")

    current_dacl = int.from_bytes(buf.raw[0:8], "little")
    if not current_dacl:
        raise Win32Error("SetEntriesInAclW", 0, "令牌没有默认 DACL 可以扩展")

    entry = EXPLICIT_ACCESS_W()
    ctypes.memset(ctypes.byref(entry), 0, ctypes.sizeof(entry))
    entry.grfAccessPermissions = FILE_ALL_ACCESS
    entry.grfAccessMode = GRANT_ACCESS
    entry.grfInheritance = 0
    entry.Trustee.TrusteeForm = 0  # TRUSTEE_IS_SID
    entry.Trustee.TrusteeType = 0  # TRUSTEE_IS_UNKNOWN
    entry.Trustee.ptstrName = ctypes.cast(sid, ctypes.c_void_p)

    new_dacl = ctypes.c_void_p()
    result = _advapi32.SetEntriesInAclW(1, ctypes.byref(entry), ctypes.c_void_p(current_dacl), ctypes.byref(new_dacl))
    if result != ERROR_SUCCESS:
        raise Win32Error("SetEntriesInAclW", result, "默认 DACL 合并")
    if not new_dacl.value:
        raise Win32Error("SetEntriesInAclW", result, "合并出了空 DACL")

    try:
        # TOKEN_DEFAULT_DACL { PACL DefaultDacl; } —— 结构体就是这个指针本身
        info = ctypes.create_string_buffer(8)
        info.raw = new_dacl.value.to_bytes(8, "little")
        if not _advapi32.SetTokenInformation(token, TokenDefaultDacl, info, 8):
            raise _last_error("SetTokenInformation", "TokenDefaultDacl")
    finally:
        _kernel32.LocalFree(new_dacl)


def _lower_integrity(token: wintypes.HANDLE, low_label_sid: ctypes.c_void_p) -> None:
    """把令牌完整性降到 Low（``S-1-16-4096``）。

    配上 :func:`grant_workspace_write` 打的 Low 标签，就构成强制完整性控制：
    令牌只能写被标了 Low 的目录，其它地方连**删**都做不到——这条是防
    ``cmd /c del`` 靠父目录 ``FILE_DELETE_CHILD`` 绕过 capability ACE 的。
    """
    length = _advapi32.GetLengthSid(low_label_sid)
    if length == 0:
        raise _last_error("GetLengthSid", "Low 完整性 SID")

    # TOKEN_MANDATORY_LABEL { SID_AND_ATTRIBUTES Label; }
    total = SID_AND_ATTRIBUTES_SIZE + length
    info = ctypes.create_string_buffer(total)
    info.raw = (
        ctypes.cast(low_label_sid, ctypes.c_void_p).value.to_bytes(8, "little")
        + SE_GROUP_INTEGRITY.to_bytes(4, "little")
        + b"\x00" * (total - 12)
    )
    if not _advapi32.SetTokenInformation(token, TokenIntegrityLevel, info, total):
        raise _last_error("SetTokenInformation", "TokenIntegrityLevel (Low)")


def _build_sid_array(sids: list[ctypes.c_void_p]) -> ctypes.Array:
    array_type = SID_AND_ATTRIBUTES * len(sids)
    array = array_type()
    for index, sid in enumerate(sids):
        array[index].Sid = ctypes.cast(sid, ctypes.c_void_p)
        array[index].Attributes = 0
    return array


def create_restricted_token(
    *,
    mode: str,
    write_sids: list[ctypes.c_void_p] | None = None,
    low_integrity: bool = True,
) -> RestrictedToken:
    """创建写受限令牌。

    受限列表（与 DSH 逐项一致）：

    - ``read-only``：``[登录 SID, Everyone]``
    - ``workspace-write``：``[登录 SID, Everyone, *write_sids]``

    ``read-only`` 故意**不带**写 SID：这样之前 ``workspace-write`` 时期留下的
    常驻授权 ACE 在只读下是**惰性**的（pass-2 只授予限制列表携带的东西），
    既收得回权限，又不至于为了重新放开再传播一遍 DACL。

    保活组（登录 SID + Everyone）两种模式都留（坑 2）。``Authenticated Users``
    与 ``INTERACTIVE``/``LOCAL`` 两种模式都不加（坑 4、坑 5）。

    Args:
        mode: ``"read-only"`` 或 ``"workspace-write"``。
        write_sids: capability SID 列表，``workspace-write`` 时至少一个。
        low_integrity: 是否降为 Low 完整性（默认是，别关）。

    Returns:
        受限令牌。任何一步失败都抛 :class:`Win32Error`，绝不放行未约束执行。

    Raises:
        Win32Error: 任一 Win32 调用失败。
        ValueError: 参数组合非法。
    """
    if mode not in ("read-only", "workspace-write"):
        raise ValueError(f"未知模式 {mode!r}；只接受 read-only / workspace-write")
    if mode == "workspace-write" and not write_sids:
        raise ValueError("workspace-write 的受限列表至少要一个写 SID")

    owned: list[ctypes.c_void_p] = []
    token: wintypes.HANDLE | None = None

    try:
        current = _open_current_process_token()
        try:
            logon_sid = _find_logon_sid(current)
            owned.append(logon_sid)
            world_sid = _world_sid()
            owned.append(world_sid)

            restricting: list[ctypes.c_void_p] = [logon_sid, world_sid]
            if mode == "workspace-write":
                restricting.extend(write_sids or [])

            array = _build_sid_array(restricting)
            token = wintypes.HANDLE()
            ok = _advapi32.CreateRestrictedToken(
                current,
                DISABLE_MAX_PRIVILEGE | WRITE_RESTRICTED,
                0,
                None,
                0,
                None,
                len(restricting),
                array,
                ctypes.byref(token),
            )
            if not ok:
                raise _last_error(
                    "CreateRestrictedToken", f"restricting SIDs: {len(restricting)}"
                )
        finally:
            _kernel32.CloseHandle(current)

        if not token.value:
            raise Win32Error("CreateRestrictedToken", 0, "拿到了空令牌句柄")

        # 坑 3：默认 DACL 必须带上一个 restricting SID，否则管道 spawn 全挂。
        # read-only 用 Everyone 顶；workspace-write 用第一个写 SID。
        grant_sid = world_sid if mode == "read-only" else (write_sids or [world_sid])[0]
        _set_default_dacl_grant(token, grant_sid)

        if low_integrity:
            low_label = sid_from_string(LOW_INTEGRITY_SID)
            owned.append(low_label)
            _lower_integrity(token, low_label)

        logger.debug(
            "[sandbox] 受限令牌就绪：mode={} restricting={} (低完整性={})",
            mode,
            len(restricting),
            low_integrity,
        )
        return RestrictedToken(handle=token, mode=mode, sids=owned)

    except BaseException:
        if token is not None and token.value:
            _kernel32.CloseHandle(token)
        for sid in owned:
            if sid and sid.value:
                _kernel32.LocalFree(sid)
        raise


def workspace_temp_grants(workspace_root: str, temp_dir: str) -> tuple[ctypes.c_void_p, ctypes.c_void_p]:
    """为「工作区 + 私有临时目录」这一对派生两个 SID。

    调用方负责把它们塞进 :func:`create_restricted_token` 的 ``write_sids``，
    并在用完后 ``LocalFree``。
    """
    from onemancompany.core.sandbox.win_acl.workspace_sid import (
        canonical_workspace,
        temp_write_sid,
        workspace_write_sid,
    )

    ws = sid_from_string(workspace_write_sid(canonical_workspace(workspace_root)))
    tmp = sid_from_string(temp_write_sid(os.path.realpath(temp_dir)))
    return ws, tmp
