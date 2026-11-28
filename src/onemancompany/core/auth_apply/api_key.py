"""Apply handler for API key auth method.

Handles both company-level and employee-level key application.
"""
from __future__ import annotations

from loguru import logger

from onemancompany.core import store as _store


async def apply_api_key_company(
    provider: str,
    api_key: str,
    model: str = "",
    base_url: str | None = None,
    chat_class: str | None = None,
) -> dict:
    """Apply an API key at the company level (Settings/.env).

    Writes the key to the environment via update_env_var and reloads settings.
    """
    from onemancompany.core.config import (
        CHAT_CLASS_ANTHROPIC,
        CHAT_CLASS_OPENAI,
        get_provider,
        update_env_var,
    )

    provider_cfg = get_provider(provider)
    if not provider_cfg:
        return {"error": "Unknown provider", "code": "invalid_provider"}

    env_key = provider_cfg.env_key

    if not env_key:
        return {"error": f"No env_key configured for provider {provider}", "code": "config_error"}

    # Write key to .env (update_env_var already calls reload_settings)
    env_var_name = env_key.upper()
    update_env_var(env_var_name, api_key)

    # [PATCH] 公司级也要落 base_url / chat_class —— 否则 custom provider
    # 只有 Key 没有端点，make_llm() 拿到的 base_url 是空串，请求必然失败。
    # 上游这里把这几个形参收了却整个丢掉（employee 级才处理），是个真实缺陷。
    if provider == "custom":
        if base_url is not None:
            update_env_var("DEFAULT_API_BASE_URL", base_url)
        if chat_class is not None:
            if chat_class not in {CHAT_CLASS_OPENAI, CHAT_CLASS_ANTHROPIC}:
                return {"error": "Invalid chat_class", "code": "invalid_chat_class"}
            update_env_var("CUSTOM_CHAT_CLASS", chat_class)

    # 顺带把"默认服务商"指向刚配好的这家 —— 否则改了 custom 的 Key，
    # DEFAULT_API_PROVIDER 还停在别家，等于白配。
    update_env_var("DEFAULT_API_PROVIDER", provider)

    # 有模型名就一起落地，并同步给创始员工（他们 profile 里还留着别家的模型名）
    default_model = (model or "").strip()
    if default_model:
        update_env_var("DEFAULT_LLM_MODEL", default_model)
        from onemancompany.core.config import sync_founding_defaults
        sync_founding_defaults(provider=provider, model=default_model)

    logger.info("Company API key applied for provider: {} (base_url={!r})",
                provider, base_url or "")

    return {
        "status": "applied",
        "scope": "company",
        "provider": provider,
        "api_key_set": True,
        "base_url_set": bool(base_url) or provider != "custom",
    }


async def apply_api_key_employee(
    provider: str,
    employee_id: str,
    api_key: str,
    model: str = "",
    base_url: str | None = None,
    chat_class: str | None = None,
) -> dict:
    """Apply an API key at the employee level (profile.yaml)."""
    from onemancompany.api.routes import _rebuild_employee_agent
    from onemancompany.core.config import CHAT_CLASS_ANTHROPIC, CHAT_CLASS_OPENAI

    update_data: dict = {
        "api_provider": provider,
        "api_key": api_key,
        "auth_method": "api_key",
    }
    if model:
        update_data["llm_model"] = model
    if provider == "custom":
        valid_chat_classes = {CHAT_CLASS_OPENAI, CHAT_CLASS_ANTHROPIC}
        if chat_class and chat_class not in valid_chat_classes:
            return {"error": "Invalid chat_class", "code": "invalid_chat_class"}
        if base_url is not None:
            update_data["api_base_url"] = base_url
        if chat_class is not None:
            update_data["custom_chat_class"] = chat_class

    await _store.save_employee(employee_id, update_data)
    _rebuild_employee_agent(employee_id)

    logger.info("Employee {} API key applied for provider: {}", employee_id, provider)

    return {
        "status": "applied",
        "scope": "employee",
        "employee_id": employee_id,
        "provider": provider,
        "api_key_set": True,
    }
