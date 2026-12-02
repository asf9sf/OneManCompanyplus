"""工作区授权：一次 ``SetNamedSecurityInfoW`` 同时写三样东西。

对照 DSH ``packages/sandbox/sandbox-windows-acl/src/acl.ts`` 的 ``grantWrite``。

一次授权 = 三个动作合并成一次系统调用：

1. **给 capability SID 授 ``GRANT_MASK``**（Write + Delete，资源管理器里显示「修改」）
2. **向 Everyone 拒绝 ``FILE_DELETE_CHILD``**，只继承到容器
3. **给该目录打 Low 完整性标签**

第 2、3 条各自堵一个真实的绕过，缺一个这套方案就只剩样子：

- 没有第 2 条：Windows 会依据**父目录**的 ``FILE_DELETE_CHILD`` 批准删除，
  而这项权限**不需要任何 restricting SID 副署**。于是受限进程能删掉授权根
  之外、但父目录允许删的文件——包括另一个授权根里的文件。
- 没有第 3 条：令牌虽然降到了 Low，但目录没标 Low，强制完整性检查不会放行，
  受限进程连自己的工作区都写不进去（这倒还安全，只是不可用）。反过来如果
  只标了标签没降令牌，标签毫无作用。

两者必须**一起**生效，所以放在同一次 ``SetNamedSecurityInfoW`` 里。

前置条件（DSH README 第 132 条）：**被授权目录必须由调用者拥有并授予
``WRITE_OWNER``**。所有者隐式只有 ``READ_CONTROL`` 和 ``WRITE_DAC``，而标签
在 SACL 里，合并应用还需要 ``WRITE_OWNER``。正常工作区（完全控制）本就满足。
注意这里**不需要管理员权限**——只要目录是自己建的就行。
"""

from __future__ import annotations

import ctypes
import os
import threading
from ctypes import wintypes

from loguru import logger

from onemancompany.core.sandbox.win_acl.token import (
    CONTAINER_INHERIT_ACE,
    EXPLICIT_ACCESS_W,
    DENY_ACCESS,
    FILE_DELETE_CHILD,
    GRANT_ACCESS,
    GRANT_MASK,
    Win32Error,
    _last_error,
)

__all__ = ["grant_write", "revoke_write", "acl_capability"]


# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------

SE_FILE_OBJECT = 1
DACL_SECURITY_INFORMATION = 0x00000004
SACL_SECURITY_INFORMATION = 0x00000010

ACL_REVISION = 2
OBJECT_INHERIT_ACE = 0x01
#: 强制标签策略：禁止向上写（Low 令牌只能写 Low 对象）
SYSTEM_MANDATORY_LABEL_NO_WRITE_UP = 0x1
ERROR_SUCCESS = 0

_advapi32 = ctypes.WinDLL("advapi32", use_last_error=True)
_kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)

_advapi32.GetNamedSecurityInfoW.argtypes = [
    wintypes.LPWSTR,
    ctypes.c_int,
    wintypes.DWORD,
    ctypes.POINTER(ctypes.c_void_p),
    ctypes.POINTER(ctypes.c_void_p),
    ctypes.POINTER(ctypes.c_void_p),
    ctypes.POINTER(ctypes.c_void_p),
    ctypes.POINTER(ctypes.c_void_p),
]
_advapi32.GetNamedSecurityInfoW.restype = wintypes.DWORD

_advapi32.SetNamedSecurityInfoW.argtypes = [
    wintypes.LPWSTR,
    ctypes.c_int,
    wintypes.DWORD,
    ctypes.c_void_p,
    ctypes.c_void_p,
    ctypes.c_void_p,
    ctypes.c_void_p,
]
_advapi32.SetNamedSecurityInfoW.restype = wintypes.DWORD

_advapi32.InitializeAcl.argtypes = [ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD]
_advapi32.InitializeAcl.restype = wintypes.BOOL

_advapi32.AddMandatoryAce.argtypes = [
    ctypes.c_void_p,
    wintypes.DWORD,
    wintypes.DWORD,
    wintypes.DWORD,
    ctypes.c_void_p,
]
_advapi32.AddMandatoryAce.restype = wintypes.BOOL

_advapi32.SetEntriesInAclW.argtypes = [
    wintypes.ULONG,
    ctypes.POINTER(EXPLICIT_ACCESS_W),
    ctypes.c_void_p,
    ctypes.POINTER(ctypes.c_void_p),
]
_advapi32.SetEntriesInAclW.restype = wintypes.DWORD

#: 同一路径的 get-merge-set 必须串行，否则两个并发授权会互相覆盖 DACL。
_PATH_LOCKS: dict[str, threading.Lock] = {}
_PATH_LOCKS_GUARD = threading.Lock()

#: 进程内「已授权」缓存。
#:
#: DSH 靠解析 DACL 里的精确 ACE / 精确 deny / 精确 label 来跳过重复应用，
#: 好处是跨进程重启也命中。这里退一步只缓存内存：重启后重新传播一次。
#: 代价是一次树传播，换来实现简单——大树重传播才是真正要避免的那件事。
_GRANTED: set[tuple[str, str]] = set()


def _path_lock(path: str) -> threading.Lock:
    key = os.path.normcase(os.path.abspath(path))
    with _PATH_LOCKS_GUARD:
        lock = _PATH_LOCKS.get(key)
        if lock is None:
            lock = threading.Lock()
            _PATH_LOCKS[key] = lock
        return lock


def _make_explicit_access(
    sid_ptr: ctypes.c_void_p, access_mode: int, mask: int, inheritance: int = 0
) -> EXPLICIT_ACCESS_W:
    entry = EXPLICIT_ACCESS_W()
    ctypes.memset(ctypes.byref(entry), 0, ctypes.sizeof(entry))
    entry.grfAccessPermissions = mask
    entry.grfAccessMode = access_mode
    entry.grfInheritance = inheritance
    entry.Trustee.TrusteeForm = 0  # TRUSTEE_IS_SID
    entry.Trustee.TrusteeType = 0  # TRUSTEE_IS_UNKNOWN
    entry.Trustee.ptstrName = ctypes.cast(sid_ptr, ctypes.c_void_p)
    return entry


def _build_low_label_acl(low_label_sid: ctypes.c_void_p, container_only: bool) -> tuple[ctypes.Array, ctypes.c_void_p]:
    """构造只含一条强制标签 ACE 的 SACL。"""
    buffer = ctypes.create_string_buffer(1024)
    acl = ctypes.cast(buffer, ctypes.c_void_p)
    if not _advapi32.InitializeAcl(acl, 1024, ACL_REVISION):
        raise _last_error("InitializeAcl", "Low 标签 ACL")

    flags = CONTAINER_INHERIT_ACE | (OBJECT_INHERIT_ACE if not container_only else 0)
    if not _advapi32.AddMandatoryAce(
        acl,
        ACL_REVISION,
        flags,
        SYSTEM_MANDATORY_LABEL_NO_WRITE_UP,
        low_label_sid,
    ):
        raise _last_error("AddMandatoryAce", "Low 标签")

    # buffer 必须活到 SetNamedSecurityInfoW 返回之后
    return buffer, acl


def grant_write(
    path: str,
    capability_sid: ctypes.c_void_p,
    low_label_sid: ctypes.c_void_p,
    world_sid: ctypes.c_void_p,
) -> None:
    """给 ``path`` 加上「能力 SID 可写 + Everyone 不得删子项 + Low 标签」。

    幂等：同一 ``(path, capability_sid)`` 在本进程内只真正 apply 一次。
    重复 apply 会把相同的安全描述符**重新传播整棵树**（提前继承），
    大工作区上那是几分钟的静默卡顿。

    Args:
        path: 要授权的目录（工作区根或私有临时目录）。
        capability_sid: 该目录的写能力 SID。
        low_label_sid: Low 完整性标签 SID（``S-1-16-4096``）。
        world_sid: Everyone SID，用于对 ``FILE_DELETE_CHILD`` 打拒绝。

    Raises:
        Win32Error: 任一 Win32 调用失败。DSH 的原话是「大声失败，而不是
            静默跳过隔离」——我们照做。
    """
    real_path = os.path.realpath(os.path.abspath(path))
    if not os.path.isdir(real_path):
        raise Win32Error("grant_write", 0, f"不是已存在的目录：{real_path}")

    key = (os.path.normcase(real_path), str(ctypes.cast(capability_sid, ctypes.c_void_p).value))
    with _path_lock(real_path):
        if key in _GRANTED:
            return

        descriptor = ctypes.c_void_p()
        owner = ctypes.c_void_p()
        group = ctypes.c_void_p()
        old_dacl = ctypes.c_void_p()
        old_sacl = ctypes.c_void_p()

        result = _advapi32.GetNamedSecurityInfoW(
            real_path,
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | SACL_SECURITY_INFORMATION,
            ctypes.byref(owner),
            ctypes.byref(group),
            ctypes.byref(old_dacl),
            ctypes.byref(old_sacl),
            ctypes.byref(descriptor),
        )
        if result != ERROR_SUCCESS:
            raise Win32Error("GetNamedSecurityInfoW", result, real_path)

        label_buffer = None
        new_dacl = ctypes.c_void_p()
        try:
            # --- DACL：拒绝 Everyone 删子项 + 给能力 SID 授 Modify ---
            entries = (EXPLICIT_ACCESS_W * 2)()
            entries[0] = _make_explicit_access(
                world_sid, DENY_ACCESS, FILE_DELETE_CHILD, CONTAINER_INHERIT_ACE
            )
            entries[1] = _make_explicit_access(capability_sid, GRANT_ACCESS, GRANT_MASK, 0)

            merge = _advapi32.SetEntriesInAclW(
                2, entries, old_dacl if old_dacl.value else None, ctypes.byref(new_dacl)
            )
            if merge != ERROR_SUCCESS:
                raise Win32Error("SetEntriesInAclW", merge, real_path)
            if not new_dacl.value:
                raise Win32Error("SetEntriesInAclW", merge, f"合并出了空 DACL：{real_path}")

            # --- SACL：Low 强制标签 ---
            label_buffer, label_acl = _build_low_label_acl(low_label_sid, container_only=False)

            apply_result = _advapi32.SetNamedSecurityInfoW(
                real_path,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | SACL_SECURITY_INFORMATION,
                None,
                None,
                new_dacl,
                label_acl,
            )
            if apply_result != ERROR_SUCCESS:
                raise Win32Error(
                    "SetNamedSecurityInfoW",
                    apply_result,
                    f"{real_path}（目录需由调用者拥有且具备 WRITE_OWNER；"
                    "DACL 只给 Modify 的目录会在这里失败）",
                )

            _GRANTED.add(key)
            logger.debug("[sandbox] 已授权写：{}", real_path)

        finally:
            if new_dacl.value:
                _kernel32.LocalFree(new_dacl)
            if descriptor.value:
                _kernel32.LocalFree(descriptor)
            del label_buffer  # 让 buffer 在 apply 之后才可能被回收


def revoke_write(path: str, capability_sid: ctypes.c_void_p) -> bool:
    """从目录 DACL 里移除能力 SID 的所有 ACE（保留其它条目）。

    只用于**私有临时目录**——工作区授权按设计常驻，作为跨会话的复用缓存，
    绝不撤销。临时目录的 ACE 是可回收的，避免可继承 ACE 在系统临时根上
    活得比实例更久。

    Low 标签**不在这里清**：同一目录上可能还有别的授权仍需要它。
    DSH 的做法是「没有其它能力授权时才清」，这里简化成不清——
    残留的 Low 标签只影响同卷内的完整性语义，下次授权仍会幂等地补 ACE。

    Args:
        path: 临时目录。
        capability_sid: 要移除的能力 SID。

    Returns:
        是否尝试了移除（目录没有 DACL 时返回 False）。
    """
    real_path = os.path.realpath(os.path.abspath(path))
    key = (os.path.normcase(real_path), str(ctypes.cast(capability_sid, ctypes.c_void_p).value))

    with _path_lock(real_path):
        descriptor = ctypes.c_void_p()
        owner = ctypes.c_void_p()
        group = ctypes.c_void_p()
        old_dacl = ctypes.c_void_p()
        old_sacl = ctypes.c_void_p()

        result = _advapi32.GetNamedSecurityInfoW(
            real_path,
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            ctypes.byref(owner),
            ctypes.byref(group),
            ctypes.byref(old_dacl),
            ctypes.byref(old_sacl),
            ctypes.byref(descriptor),
        )
        if result != ERROR_SUCCESS:
            logger.warning("[sandbox] revoke_write 读安全描述符失败：{} (Win32 {})", real_path, result)
            return False

        if not old_dacl.value:
            if descriptor.value:
                _kernel32.LocalFree(descriptor)
            _GRANTED.discard(key)
            return False

        new_dacl = ctypes.c_void_p()
        try:
            entry = _make_explicit_access(capability_sid, 4, 0)  # REVOKE_ACCESS
            merge = _advapi32.SetEntriesInAclW(1, ctypes.byref(entry), old_dacl, ctypes.byref(new_dacl))
            if merge != ERROR_SUCCESS:
                logger.warning("[sandbox] revoke_write 合并 DACL 失败：{} (Win32 {})", real_path, merge)
                return False

            apply_result = _advapi32.SetNamedSecurityInfoW(
                real_path, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, None, None, new_dacl, None
            )
            if apply_result != ERROR_SUCCESS:
                logger.warning(
                    "[sandbox] revoke_write 应用 DACL 失败：{} (Win32 {})", real_path, apply_result
                )
                return False

            _GRANTED.discard(key)
            return True
        finally:
            if new_dacl.value:
                _kernel32.LocalFree(new_dacl)
            if descriptor.value:
                _kernel32.LocalFree(descriptor)


def acl_capability() -> bool:
    """本机是否真的能跑 ACL 后端。

    只做一次廉价探测：能不能拿到自己进程令牌所在的文件系统 API。
    真正的可用性由「授权一个真实目录」来证明——探测在这里不做假动作。
    """
    return os.name == "nt"
