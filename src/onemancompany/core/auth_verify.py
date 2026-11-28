"""Shared chat-probe verifier for provider connectivity.

Used by:
- POST /api/auth/verify (onboarding)
- heartbeat.py (periodic health checks)
"""
from __future__ import annotations

import asyncio

from loguru import logger

from onemancompany.core.config import CHAT_CLASS_ANTHROPIC, CHAT_CLASS_OPENAI


def _make_openai_client(api_key: str, base_url: str):
    """Create an async OpenAI client."""
    from openai import AsyncOpenAI
    return AsyncOpenAI(api_key=api_key, base_url=base_url)


def _make_anthropic_client(api_key: str):
    """Create an async Anthropic client."""
    from anthropic import AsyncAnthropic
    return AsyncAnthropic(api_key=api_key)


async def probe_health(
    provider: str,
    api_key: str,
    *,
    timeout: float = 15.0,
    base_url: str = "",
) -> tuple[bool, str]:
    """Verify API key via provider health endpoint (zero tokens consumed).

    Uses the provider's health_url with the API key as auth header.
    Returns (ok, error_message).

    [PATCH] custom / azure 这类"端点由用户填"的 provider，注册表里 health_url
    是空的。上游直接返回 "No health endpoint"——用户点了 Test 明明 Key 和地址都
    对，却被告知没法测。这里改成拿用户的 base_url 去 GET {base}/models：
    OpenAI 兼容服务绝大多数都实现了这个端点，用它做健康检查零 token 消耗。
    """
    from onemancompany.core.config import get_provider, settings

    provider_cfg = get_provider(provider)
    health_url = provider_cfg.health_url if provider_cfg else ""
    if not health_url:
        # 用户填的端点兜底
        endpoint = (base_url or "").strip() or (settings.default_api_base_url or "").strip()
        if provider in ("custom", "azure") and endpoint:
            health_url = endpoint.rstrip("/") + "/models"
        else:
            hint = ""
            if provider in ("custom", "azure"):
                hint = " — fill in Base URL first"
            return False, f"No health endpoint for provider '{provider}'{hint}"

    import httpx

    headers: dict[str, str] = {}
    params: dict[str, str] = {}
    if provider_cfg and provider_cfg.health_auth == "anthropic":
        headers["x-api-key"] = api_key
        headers["anthropic-version"] = "2023-06-01"
    elif provider_cfg and provider_cfg.health_auth == "query_param":
        params["key"] = api_key
    else:
        headers["Authorization"] = f"Bearer {api_key}"

    try:
        async with httpx.AsyncClient(timeout=timeout) as client:
            resp = await client.get(health_url, headers=headers, params=params)
            if resp.status_code in (200, 201):
                logger.debug("probe_health OK for {}", provider)
                return True, ""
            # 部分网关禁了 /models（返回 404/405），但 Key 本身是好的。
            # 这种情况不能判死 —— 如实说明"端点不通，需要填模型名才能做真实测试"。
            if resp.status_code in (404, 405) and provider in ("custom", "azure"):
                return False, (f"{health_url} returned HTTP {resp.status_code} — "
                               f"this gateway may not expose /models; "
                               f"type a model name and Test again")
            return False, f"HTTP {resp.status_code}: {resp.text[:200]}"
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        error_msg = str(exc)
        if len(error_msg) > 200:
            error_msg = error_msg[:200] + "..."
        logger.debug("probe_health failed for {}: {}", provider, error_msg)
        return False, error_msg


async def probe_chat(
    provider: str,
    api_key: str,
    model: str,
    *,
    timeout: float = 30.0,
    base_url: str = "",
    chat_class: str = "",
) -> tuple[bool, str]:
    """Send a minimal chat request to verify provider connectivity.

    Returns (ok, error_message) — ok=True means connectivity verified.
    """
    from onemancompany.core.config import get_provider, settings

    provider_cfg = get_provider(provider)
    resolved_base_url = base_url or (provider_cfg.base_url if provider_cfg else "")
    # [PATCH] custom / azure 注册表里 base_url 是空的，要靠用户填的那个。
    # 前端没传（比如点了"用已保存的 Key"）就退回 settings 里已落盘的值。
    if not resolved_base_url and provider in ("custom", "azure"):
        resolved_base_url = (settings.default_api_base_url or "").strip()
    resolved_chat_class = chat_class or (provider_cfg.chat_class if provider_cfg else CHAT_CLASS_OPENAI)
    if provider == "custom" and not chat_class:
        resolved_chat_class = settings.custom_chat_class or CHAT_CLASS_OPENAI

    if not resolved_base_url:
        return False, (f"No Base URL for provider '{provider}' — "
                       f"fill in the endpoint (e.g. https://api.openai.com/v1) and save first")

    try:
        if resolved_chat_class == CHAT_CLASS_ANTHROPIC:
            client = _make_anthropic_client(api_key)
            await asyncio.wait_for(
                client.messages.create(
                    model=model,
                    max_tokens=1,
                    messages=[{"role": "user", "content": "hi"}],
                ),
                timeout=timeout,
            )
        else:
            client = _make_openai_client(api_key, resolved_base_url)
            await asyncio.wait_for(
                client.chat.completions.create(
                    model=model,
                    max_tokens=1,
                    messages=[{"role": "user", "content": "hi"}],
                ),
                timeout=timeout,
            )
        return True, ""
    except asyncio.TimeoutError:
        return False, f"Connection timeout ({timeout}s)"
    except asyncio.CancelledError:
        raise
    except Exception as exc:
        error_msg = str(exc)
        if len(error_msg) > 200:
            error_msg = error_msg[:200] + "..."
        logger.debug("probe_chat failed for {}/{}: {}", provider, model, error_msg)
        return False, error_msg
