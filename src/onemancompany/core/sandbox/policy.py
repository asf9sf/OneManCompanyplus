"""按会话解析沙盒模式——事件日志就是存储。

对照 DSH 的 ``packages/sandbox/sandbox-policy/src/session-mode.ts``。

DSH 的做法只有一句话：

    effective = 会话里最后一条 ``sandbox/mode`` 事件 ?? 部署默认值

好处全是「不引入额外东西」换来的：

- **重启后仍然有效**：事件已经落盘，重放即恢复，不需要第二个配置文件。
- **多会话天然隔离**：各会话只能看到自己日志里的那条叠加。
- **没有带外状态**：切换模式这件事本身就是那条事件，没有别的写路径。
- **执行与展示同源**：模型看到的策略和实际生效的策略 fold 的是同一份数据。

OMC 的 ``runtime/events.jsonl`` 已经是 append-only + 哈希链的结构化真值
（:mod:`onemancompany.core.checkpoint`），所以这里直接拿它当存储，
不自造一套会话状态。
"""

from __future__ import annotations

import os
from functools import lru_cache

from loguru import logger

from onemancompany.core.sandbox.contract import (
    CONFINED_MODES,
    SandboxExecutionPolicy,
    SandboxMode,
    coerce_mode,
)

__all__ = [
    "SANDBOX_MODES",
    "DEFAULT_MODE",
    "effective_mode",
    "resolve_policy",
    "set_mode",
    "EVENT_TYPE",
]

#: 事件类型名。带斜杠是为了和 DSH 的 ``sandbox/mode`` 保持同一套命名，
#: 也便于在 events.jsonl 里一眼筛出来（与 ``approval/*`` 同一惯例）。
EVENT_TYPE = "sandbox/mode"

#: 全部合法模式，供 UI 选项与不可信输入校验。
SANDBOX_MODES: tuple[SandboxMode, ...] = (
    SandboxMode.READ_ONLY,
    SandboxMode.WORKSPACE_WRITE,
    SandboxMode.DANGER_FULL_ACCESS,
)

#: 部署默认值。
#:
#: 选 ``workspace-write`` 而不是 ``read-only``：OMC 的员工 agent 天天要写项目文件，
#: 默认只读等于让整个产品不可用，最后一定会被人整体放开成 full-access——
#: 那才是真正把沙箱变成摆设。DSH 的 acp-agent 示例同样是这个默认。
DEFAULT_MODE = SandboxMode.WORKSPACE_WRITE

#: 允许用环境变量整体覆盖默认值（测试与排障用）。
_ENV_DEFAULT = "OMC_SANDBOX_MODE"


def _deployment_default() -> SandboxMode:
    """部署默认模式：环境变量 > config.yaml > 内置默认。"""
    raw = (os.getenv(_ENV_DEFAULT) or "").strip()
    if raw:
        try:
            return coerce_mode(raw)
        except ValueError as exc:
            logger.warning("[sandbox] {} 取值非法，忽略：{}", _ENV_DEFAULT, exc)

    try:
        from onemancompany.core.config import load_app_config

        cfg = load_app_config() or {}
        # 顶层 ``sandbox:`` 是进程沙盒（本模块）的配置；
        # ``tools.sandbox`` 是另一套东西（OpenSandbox 容器），两者互不干扰。
        section = cfg.get("sandbox")
        if not isinstance(section, dict):
            section = {}
        raw = str(section.get("mode") or "").strip()
        if raw:
            return coerce_mode(raw)
    except Exception as exc:  # 配置读不到绝不能拖垮执行路径
        logger.debug("[sandbox] 读取部署默认模式失败，用内置默认：{}", exc)

    return DEFAULT_MODE


def set_mode(project_dir: str, mode: "SandboxMode | str", *, employee_id: str = "") -> bool:
    """切换某个会话的沙盒模式——**唯一**的写入路径。

    切换动作本身即事件，没有任何东西在带外修改模式状态。

    生效时机是「该会话下一次受约束调用」（bash 或 fs），因为消费方每次都
    重新 fold；已经跑起来的命令不会被改变。

    Args:
        project_dir: 会话所属项目目录（事件流的落点）。
        mode: 后续所有受约束调用要跑的模式。
        employee_id: 谁切的，写进事件便于追溯。

    Returns:
        是否成功落盘。写失败不影响主流程。
    """
    resolved = coerce_mode(mode)
    try:
        from onemancompany.core.checkpoint import record_event

        event = record_event(
            project_dir,
            EVENT_TYPE,
            employee_id=employee_id,
            content={"mode": resolved.value},
        )
        if event is None:
            logger.warning("[sandbox] 模式切换未落盘：project={} mode={}", project_dir, resolved.value)
            return False
        logger.info("[sandbox] 会话模式已切换：project={} mode={}", project_dir, resolved.value)
        return True
    except Exception as exc:  # pragma: no cover - 磁盘异常
        logger.warning("[sandbox] 写入 sandbox/mode 事件失败：{}", exc)
        return False


def effective_mode(project_dir: str | None) -> SandboxMode:
    """fold 出该会话此刻生效的模式。

    取最后一条 ``sandbox/mode`` 事件；没有就退回部署默认值。

    注意 :func:`read_events` 的 ``limit`` 会截断到最近 N 条，这里必须传 0
    （不截断）——模式事件可能出现在很久以前，被后来几百条工具事件挤出窗口。
    这类事件总量极小，全量扫一遍的代价可以忽略。
    """
    if not project_dir:
        return _deployment_default()

    try:
        from onemancompany.core.checkpoint import read_events

        events = read_events(project_dir, limit=0, event_type=EVENT_TYPE)
    except Exception as exc:  # pragma: no cover - 磁盘异常
        logger.debug("[sandbox] 读取事件流失败，用默认模式：{}", exc)
        return _deployment_default()

    for event in reversed(events):
        payload = event.get("content") or event.get("payload") or {}
        raw = payload.get("mode") if isinstance(payload, dict) else None
        if not raw:
            continue
        try:
            return coerce_mode(raw)
        except ValueError:
            # 历史事件里存了非法值：跳过继续往前找，而不是整体报错
            logger.warning("[sandbox] 事件流里有非法模式 {!r}，跳过", raw)
            continue

    return _deployment_default()


def resolve_policy(
    workspace_root: str,
    *,
    project_dir: str | None = None,
    employee_id: str = "",
    additional_writable_roots: tuple[str, ...] = (),
) -> SandboxExecutionPolicy:
    """为一次能力调用解析出完整策略。

    这是「消费方边界上的显式解析步骤」——provider 拿到手的策略必须已经是
    完全指定的，不允许它自己再补默认值（否则并发调用会互相污染）。

    Args:
        workspace_root: 本次调用的工作区根（通常是项目目录）。
        project_dir: 用哪个会话的事件流来 fold 模式；省略则用 ``workspace_root``。
        employee_id: 调用者身份，进 ``session_id``。
        additional_writable_roots: ``workspace-write`` 下的额外可写目录。

    Returns:
        完整策略。``mode`` 若被 fold 成 ``danger-full-access``，调用方应自行
        绕过 :meth:`SandboxProvider.confine` 直接 spawn。
    """
    session_dir = project_dir or workspace_root
    mode = effective_mode(session_dir)
    return SandboxExecutionPolicy(
        mode=mode,
        workspace_root=workspace_root,
        additional_writable_roots=tuple(additional_writable_roots),
        session_id=f"{session_dir}|{employee_id}" if employee_id else session_dir,
    )


def is_confined(mode: SandboxMode) -> bool:
    """该模式是否需要真的套约束。"""
    return mode in CONFINED_MODES
