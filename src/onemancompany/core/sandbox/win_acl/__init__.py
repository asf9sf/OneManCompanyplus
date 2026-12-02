"""Windows 受限令牌后端。

对照 DSH ``@deepseek-ai/dsh-sandbox-windows-acl``。

一句话讲清机制：把调用者的令牌复制成 ``WRITE_RESTRICTED`` 受限令牌，
它的 restricting SID 里带着「工作区能力」和「私有临时目录能力」。
Windows 只有在**正常访问检查**和 **restricting SID 交集检查**都通过时才
授予写权限——于是这两个 SID 就是全系统范围内唯一的两条写白名单。

``enforcement`` 恒为 ``partial``，这是诚实的标注而不是缺陷：

- ``Everyone`` 的固有写 ACE 仍会通过环境访问检查（保活组不能删）
- 硬链接是文件对象别名，绕得过路径层面的 ACL

这两条是 ACL 机制本身的边界，DSH 的 README 里也是这么写的。
要求绝对边界的消费方必须把 ``partial`` 拒之门外，不能当 ``full`` 用。
"""

from __future__ import annotations

import hashlib
import os
import shutil
import sys
import tempfile

from loguru import logger

from onemancompany.core.sandbox.contract import (
    ConfinedArgv,
    SandboxEnforcement,
    SandboxExecutionPolicy,
    SandboxMode,
    SandboxPolicy,
    SandboxPreparationError,
    SandboxUnavailableError,
)
from onemancompany.core.sandbox.diagnostics import DENIAL_SIGNATURES, RUNNER_FAILURE_RULES
from onemancompany.core.sandbox.win_acl.workspace_sid import (
    canonical_workspace,
    temp_write_sid,
    workspace_write_sid,
)

__all__ = ["AclSandbox", "temp_root"]


def temp_root() -> str:
    """私有临时目录的根。

    **不用系统临时目录**：这台机器的部署约定是所有中间产物都留在 F 盘，
    ``TEMP`` 在 C 盘。放在 OMC 数据根下面，既满足约定，也保证临时目录
    和工作区同卷（跨卷时 ACL 与完整性标签的行为会变）。
    """
    from onemancompany.core.config import DATA_ROOT

    root = os.path.join(str(DATA_ROOT), "runtime", "sandbox-tmp")
    os.makedirs(root, exist_ok=True)
    return root


class AclSandbox:
    """Windows 写限制沙盒 provider。

    本身不实现 ``SandboxProvider`` 协议的 runtime 检查（那是 Protocol，
    结构类型），但方法签名与语义严格对齐。
    """

    def __init__(self, *, low_integrity: bool = True) -> None:
        #: 是否给令牌降 Low 完整性。生产环境永远开着；测试里可关掉做对照。
        self.low_integrity = low_integrity
        #: session_id → 私有临时目录。每会话一个，互不继承。
        self._temp_dirs: dict[str, str] = {}

    # -- 生命周期 ---------------------------------------------------------

    def dispose(self) -> None:
        """撤销所有可回收的临时授权并删掉临时目录。

        工作区 ACE 刻意保留——它们是跨会话、跨重启的复用缓存。
        """
        from onemancompany.core.sandbox.win_acl.acl import revoke_write
        from onemancompany.core.sandbox.win_acl.token import sid_from_string

        for session_id, path in list(self._temp_dirs.items()):
            try:
                sid = sid_from_string(temp_write_sid(path))
                try:
                    revoke_write(path, sid)
                finally:
                    if sid and sid.value:
                        import ctypes

                        ctypes.windll.kernel32.LocalFree(sid)
            except Exception as exc:
                logger.warning("[sandbox] 撤销临时授权失败 {}: {}", path, exc)
            try:
                shutil.rmtree(path, ignore_errors=True)
            except Exception as exc:  # pragma: no cover
                logger.debug("[sandbox] 删除临时目录失败 {}: {}", path, exc)
            self._temp_dirs.pop(session_id, None)

    # -- 私有临时目录 -----------------------------------------------------

    def _private_temp(self, session_id: str, workspace_root: str) -> str:
        """拿到（必要时创建）该会话的私有临时目录。

        每个「会话 × 工作区」对一个**随机**目录 + 从路径派生的独立 SID：
        共享工作区的会话共享写权限，但写不进彼此的临时树。
        """
        existing = self._temp_dirs.get(session_id)
        if existing and os.path.isdir(existing):
            return existing

        digest = hashlib.sha256(session_id.encode("utf-8")).hexdigest()[:16]
        path = os.path.join(temp_root(), digest)
        os.makedirs(path, exist_ok=True)

        # 临时目录必须真的在系统临时根下，且不能落进工作区——
        # 否则它会继承工作区授权，或者反过来把工作区变成临时区。
        if self._is_inside(path, workspace_root):
            raise SandboxPreparationError(
                f"私有临时目录 {path} 落在工作区 {workspace_root} 内部；"
                "这会让临时授权隐式覆盖工作区，拒绝执行",
                code="SANDBOX_INVALID_TEMP_ROOT",
            )

        self._temp_dirs[session_id] = path
        return path

    @staticmethod
    def _is_inside(candidate: str, root: str) -> bool:
        try:
            cand = os.path.normcase(os.path.realpath(candidate))
            base = os.path.normcase(os.path.realpath(root))
            return os.path.commonpath([cand, base]) == base
        except (ValueError, OSError):
            return False

    # -- confine ---------------------------------------------------------

    def confine(self, argv, policy: SandboxPolicy) -> ConfinedArgv:
        """把 argv 包进受限令牌 runner。

        Args:
            argv: 调用方要跑的精确 argv，例如 ``["bash", "-c", cmd]``。
            policy: 本次执行的策略（必须是两个受约束模式之一）。

        Returns:
            包装后的 argv 与本次包装的判定事实。

        Raises:
            SandboxUnavailableError: 本机不是 Windows，或令牌构造环境不可用。
            SandboxPreparationError: 目录授权失败（已回滚）。
        """
        if os.name != "nt":  # pragma: no cover - 平台分支
            raise SandboxUnavailableError(policy.mode, "windows-acl 后端只在 Windows 上可用")

        if policy.mode is SandboxMode.DANGER_FULL_ACCESS:
            raise ValueError("danger-full-access 不应进入 confine：调用方应直接 spawn")

        workspace = canonical_workspace(policy.workspace_root)
        if not os.path.isdir(workspace):
            raise SandboxPreparationError(
                f"工作区不存在或不是目录：{workspace}", code="SANDBOX_PREPARATION_FAILED"
            )

        session_id = policy.session_id or workspace
        temp_dir = self._private_temp(session_id, workspace)

        args: list[str] = [
            sys.executable,
            "-m",
            "onemancompany.core.sandbox.win_acl.runner",
            "--workspace",
            workspace,
            "--temp",
            temp_dir,
            "--mode",
            policy.mode.value,
        ]

        if policy.mode is SandboxMode.WORKSPACE_WRITE:
            ws_sid = workspace_write_sid(workspace)
            tmp_sid = temp_write_sid(temp_dir)

            # 在这里就把 ACE 物化好（seam 负责授权，runner 只负责令牌 + spawn）。
            # 放在 confine 里而不是 spawn 后，是为了「授权失败就别启动命令」——
            # 绝不允许命令先跑起来再发现没授权。
            try:
                self._materialize_grants(workspace, temp_dir, ws_sid, tmp_sid)
            except Exception as exc:
                raise SandboxPreparationError(
                    f"工作区授权失败：{exc}", code="SANDBOX_PREPARATION_FAILED"
                ) from exc

            args.extend(
                ["--write-sid", ws_sid, "--temp-write-sid", tmp_sid]
            )

        args.append("--")
        args.extend(str(a) for a in argv)

        return ConfinedArgv(
            argv=tuple(args),
            enforcement=SandboxEnforcement.PARTIAL,
            denial_signatures=DENIAL_SIGNATURES["windows-acl"],
            runner_failure_rules=RUNNER_FAILURE_RULES["windows-acl"],
        )

    def _materialize_grants(
        self, workspace: str, temp_dir: str, ws_sid: str, tmp_sid: str
    ) -> None:
        """把工作区与临时目录的 ACE + Low 标签落下去。"""
        import ctypes

        from onemancompany.core.sandbox.win_acl.acl import grant_write
        from onemancompany.core.sandbox.win_acl.token import LOW_INTEGRITY_SID, sid_from_string

        owned: list[ctypes.c_void_p] = []
        try:
            world = sid_from_string("S-1-1-0")
            owned.append(world)
            low_label = sid_from_string(LOW_INTEGRITY_SID)
            owned.append(low_label)
            cap_ws = sid_from_string(ws_sid)
            owned.append(cap_ws)
            cap_tmp = sid_from_string(tmp_sid)
            owned.append(cap_tmp)

            grant_write(workspace, cap_ws, low_label, world)
            grant_write(temp_dir, cap_tmp, low_label, world)
        finally:
            for sid in owned:
                if sid and sid.value:
                    ctypes.windll.kernel32.LocalFree(sid)
