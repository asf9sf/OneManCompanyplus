"""工作区写身份：从规范化路径确定性派生的 ``S-1-4-x-y`` SID。

对照 DSH ``packages/sandbox/sandbox-windows-acl/src/workspace-sid.ts``，
算法逐位对齐（同样的 sha256、同样的 30 位取模、同样的 ``+1`` 偏移），
否则同一台机器上新旧实现会派生出两个不同的 SID，工作区授权白做一遍。

为什么是「派生」而不是随机：

- **确定性** → 同一个工作区的每次执行（跨会话、跨重启、跨调用）都携带
  同一个写 SID，于是工作区根上那条 ACE 每台机器每工作区只物化一次。
  之后每次 grant 都命中「精确 ACE 跳过」，不会把整棵树重新传播一遍
  （大工作区上那是几分钟的静默卡顿）。
- **不是秘密** → 这个 SID 的权限完全由「谁的名字出现在 ACE 里」定义，
  ACE 只存在于工作区树和该会话的私有临时目录上。SID 字符串本身泄露了
  也没用，因为别的令牌根本不携带它。

输入**必须**是规范化路径（Windows 上用 ``realpath``）：大小写、8.3 短名、
符号链接这些不同写法要先收敛成同一个，否则同一个目录会派生出第二个身份。
代价是一次多余的树传播——能自愈，但没必要。

重命名工作区目录会派生新 SID：旧 ACE 变成惰性残留，下次会话重新传播一次。
"""

from __future__ import annotations

import hashlib
import os

__all__ = ["temp_write_sid", "workspace_write_sid", "canonical_workspace"]


#: 子授权数是 30 位——和令牌层、ACE 层携带的 capability 形状对齐。
_SID_MAX = 2**30 - 1


def _subauthorities(digest: bytes, *, temp_domain: bool = False) -> str:
    """把摘要的前 8 字节摊成两个 30 位子授权。"""
    first = (int.from_bytes(digest[0:4], "little") % _SID_MAX) + 1
    second = (int.from_bytes(digest[4:8], "little") % _SID_MAX) + 1
    if temp_domain:
        # 固定第三段，和所有两段的「工作区 SID」在命名空间上隔开
        return f"S-1-4-{first}-{second}-1"
    return f"S-1-4-{first}-{second}"


def canonical_workspace(workspace_root: str) -> str:
    """把工作区路径收敛成派生用的规范形式。

    Windows 上 ``os.path.realpath`` 会展开符号链接并给出真实大小写，
    这正是 DSH 用 ``realpathSync.native`` 的理由。
    """
    return os.path.realpath(os.path.abspath(workspace_root))


def workspace_write_sid(workspace_root: str) -> str:
    """派生工作区的写 SID。

    Args:
        workspace_root: **规范化之后**的工作区路径。

    Returns:
        SDDL 字符串形式，例如 ``S-1-4-12345678-87654321``。
    """
    digest = hashlib.sha256(workspace_root.encode("utf-8")).digest()
    return _subauthorities(digest)


def temp_write_sid(temp_dir: str) -> str:
    """派生一个私有临时目录的写 SID。

    随机目录路径本身就是能力身份；前面拼 ``b"temp\\x00"`` 做域分隔，
    保证它永远落在和两段工作区 SID 不同的命名空间里——共用身份会让
    兄弟会话互相能写对方的临时树。
    """
    hasher = hashlib.sha256()
    hasher.update(b"temp\x00")
    hasher.update(temp_dir.encode("utf-8"))
    return _subauthorities(hasher.digest(), temp_domain=True)
