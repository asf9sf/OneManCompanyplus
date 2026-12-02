"""平台后端链——按当前系统挑一个 runner，挑不到就失败关闭。

对照 DSH ``@deepseek-ai/dsh-sandbox-local``。

DSH 的链是：
- Linux：功能探测 ``bwrap``，不可用则退到自带的 ``landlock-run``（约 300 行 C）
- macOS：``sandbox-exec``（Seatbelt）
- Windows：受限令牌 runner

这里目前只实现了 Windows 一档。Linux/macOS **没有实现就是没有实现**，
直接抛 :class:`SandboxUnavailableError`——绝不像某些实现那样「没有后端就
静默裸跑」。宁可命令跑不了，也不能假装有边界。

要补 Linux 只需要加一个 ``bwrap`` provider：把 ``argv`` 包成
``["bwrap", "--ro-bind", "/", "/", "--bind", root, root, ..., "--", *argv]``，
其余逻辑（拒绝方言、失败分类、策略解析）一行都不用改。这就是接缝的价值。
"""

from __future__ import annotations

import os
import sys
from typing import Sequence

from loguru import logger

from onemancompany.core.sandbox.contract import (
    ConfinedArgv,
    SandboxExecutionPolicy,
    SandboxMode,
    SandboxPolicy,
    SandboxUnavailableError,
)

__all__ = ["LocalSandboxProvider", "get_provider"]


class LocalSandboxProvider:
    """按平台选择本地后端，缓存选择结果。

    选择只做一次：探测/构造有成本，而平台在进程生命周期内不会变。
    选不出来就一直是 ``unavailable``，每个受约束调用都失败关闭。
    """

    def __init__(self) -> None:
        self._backend = None
        self._resolved = False

    def _resolve(self):
        """挑后端。返回后端的 confine 实现，或 None 表示本机没有可用后端。"""
        if self._resolved:
            return self._backend
        self._resolved = True

        if os.name == "nt":
            try:
                from onemancompany.core.sandbox.win_acl import AclSandbox

                self._backend = AclSandbox()
                logger.info("[sandbox] 后端选定：windows-acl（受限令牌，enforcement=partial）")
            except Exception as exc:
                logger.warning("[sandbox] windows-acl 后端初始化失败：{}", exc)
                self._backend = None
        else:
            # POSIX 分支尚未实现。这里**故意**什么都不做：
            # 装一个假的分支让它「看起来能用」比没有更危险。
            logger.warning(
                "[sandbox] 平台 {} 暂无沙盒后端实现；受约束调用将失败关闭", sys.platform
            )
            self._backend = None

        return self._backend

    def confine(self, argv: Sequence[str], policy: SandboxPolicy) -> ConfinedArgv:
        """把 argv 包进平台后端。

        Raises:
            SandboxUnavailableError: 本机没有可用后端——命令不会执行。
        """
        backend = self._resolve()
        if backend is None:
            raise SandboxUnavailableError(
                policy.mode,
                f"平台 {sys.platform} 上没有可用的沙盒后端",
            )
        return backend.confine(argv, policy)

    def dispose(self) -> None:
        """释放后端持有的可回收主机状态。"""
        backend = self._backend
        dispose = getattr(backend, "dispose", None)
        if callable(dispose):
            try:
                dispose()
            except Exception as exc:
                logger.warning("[sandbox] 后端清理失败：{}", exc)
        self._backend = None
        self._resolved = False


#: 进程级单例。provider 内部持有临时目录映射与授权缓存，必须复用。
_PROVIDER: LocalSandboxProvider | None = None


def get_provider() -> LocalSandboxProvider:
    """拿到进程级 provider。

    刻意不做惰性线程安全单例的复杂处理：服务是单进程 asyncio，
    provider 的构造本身不阻塞，重复构造最多丢一次缓存。
    """
    global _PROVIDER
    if _PROVIDER is None:
        _PROVIDER = LocalSandboxProvider()
    return _PROVIDER


def reset_provider_for_tests() -> None:
    """测试用：丢掉单例，让下次调用重新选后端。"""
    global _PROVIDER
    if _PROVIDER is not None:
        _PROVIDER.dispose()
    _PROVIDER = None
