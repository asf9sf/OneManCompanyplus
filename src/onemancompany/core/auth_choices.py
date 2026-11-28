"""AUTH_CHOICE_GROUPS — UI/onboarding flow data for provider auth selection.

Separate from PROVIDER_REGISTRY (config.py) which handles connection parameters.
This module handles UI grouping, auth method options, and availability flags.
"""
from __future__ import annotations

from dataclasses import dataclass, field


@dataclass
class AuthChoiceOption:
    """A single auth method option within a provider group."""
    value: str
    label: str
    hint: str = ""
    provider: str = ""
    auth_method: str = "api_key"
    available: bool = True


@dataclass
class AuthChoiceGroup:
    """A provider group containing one or more auth method options."""
    group_id: str
    label: str
    hint: str
    choices: list[AuthChoiceOption] = field(default_factory=list)


AUTH_CHOICE_GROUPS: list[AuthChoiceGroup] = [
    AuthChoiceGroup("openai", "OpenAI", "Codex 授权 或 API Key", [
        AuthChoiceOption("openai-codex", "Codex 授权", provider="openai", auth_method="codex", available=False),
        AuthChoiceOption("openai-api-key", "API Key", provider="openai", auth_method="api_key"),
    ]),
    AuthChoiceGroup("anthropic", "Anthropic", "安装令牌 或 API Key", [
        AuthChoiceOption("anthropic-setup-token", "安装令牌", provider="anthropic", auth_method="setup_token"),
        AuthChoiceOption("anthropic-api-key", "API Key", provider="anthropic", auth_method="api_key"),
    ]),
    AuthChoiceGroup("kimi", "Moonshot AI (Kimi)", "API Key", [
        AuthChoiceOption("kimi-api-key", "API Key", provider="kimi", auth_method="api_key"),
    ]),
    AuthChoiceGroup("deepseek", "DeepSeek", "API Key", [
        AuthChoiceOption("deepseek-api-key", "API Key", provider="deepseek", auth_method="api_key"),
    ]),
    AuthChoiceGroup("qwen", "Qwen", "OAuth 授权 或 API Key", [
        AuthChoiceOption("qwen-oauth", "OAuth", provider="qwen", auth_method="oauth", available=False),
        AuthChoiceOption("qwen-api-key", "API Key", provider="qwen", auth_method="api_key"),
    ]),
    AuthChoiceGroup("zhipu", "智谱 (GLM)", "API Key", [
        AuthChoiceOption("zhipu-api-key", "API Key", provider="zhipu", auth_method="api_key"),
    ]),
    AuthChoiceGroup("groq", "Groq", "API Key", [
        AuthChoiceOption("groq-api-key", "API Key", provider="groq", auth_method="api_key"),
    ]),
    AuthChoiceGroup("together", "Together AI", "API Key", [
        AuthChoiceOption("together-api-key", "API Key", provider="together", auth_method="api_key"),
    ]),
    AuthChoiceGroup("openrouter", "OpenRouter", "API Key", [
        AuthChoiceOption("openrouter-api-key", "API Key", provider="openrouter", auth_method="api_key"),
    ]),
    AuthChoiceGroup("google", "Google Gemini", "OAuth 授权 或 API Key", [
        # Values must follow the {group_id}-{method} convention (#405): the Settings
        # UI saves a key by POSTing choice=f"{group_id}-api-key".
        AuthChoiceOption("google-oauth", "Gemini CLI 授权", provider="google", auth_method="oauth", available=False),
        AuthChoiceOption("google-api-key", "API Key", provider="google", auth_method="api_key"),
    ]),
    AuthChoiceGroup("minimax", "MiniMax", "OAuth 授权 或 API Key", [
        AuthChoiceOption("minimax-oauth", "OAuth", provider="minimax", auth_method="oauth", available=False),
        AuthChoiceOption("minimax-api-key", "API Key", provider="minimax", auth_method="api_key"),
    ]),
    AuthChoiceGroup("azure", "Azure AI Foundry", "兼容 OpenAI 的 v1 端点 + API Key", [
        AuthChoiceOption("azure-api-key", "API Key", provider="azure", auth_method="api_key"),
    ]),
    AuthChoiceGroup("custom", "自定义服务商", "任何兼容 OpenAI / Anthropic 协议的端点", [
        AuthChoiceOption("custom-api-key", "自定义 API Key", provider="custom", auth_method="api_key"),
    ]),
]


def resolve_auth_choice(choice_value: str) -> AuthChoiceOption | None:
    """Look up an AuthChoiceOption by its value string."""
    for group in AUTH_CHOICE_GROUPS:
        for option in group.choices:
            if option.value == choice_value:
                return option
    return None


def validate_registry_consistency() -> list[str]:
    """Check AUTH_CHOICE_GROUPS invariants.

    1. Every group_id must exist in PROVIDER_REGISTRY.
    2. Every group with an api_key option must expose it under the value
       f"{group_id}-api-key" — the Settings UI constructs that value client-side
       (frontend _saveProviderKey), so a divergence makes Save fail with
       "Unknown auth choice" (#405). Catch it at startup instead of at runtime.
    """
    from onemancompany.core.config import PROVIDER_REGISTRY
    warnings = []
    for group in AUTH_CHOICE_GROUPS:
        if group.group_id not in PROVIDER_REGISTRY:
            warnings.append(
                f"AUTH_CHOICE_GROUPS group_id '{group.group_id}' "
                f"not found in PROVIDER_REGISTRY"
            )
        api_key_values = {c.value for c in group.choices if c.auth_method == "api_key"}
        expected = f"{group.group_id}-api-key"
        if api_key_values and expected not in api_key_values:
            warnings.append(
                f"AUTH_CHOICE_GROUPS group '{group.group_id}' has an api_key option "
                f"but none with value '{expected}' — the Settings UI cannot save it"
            )
    return warnings


def get_auth_groups_json() -> list[dict]:
    """Serialize AUTH_CHOICE_GROUPS for the /api/auth/providers endpoint."""
    result = []
    for group in AUTH_CHOICE_GROUPS:
        result.append({
            "group_id": group.group_id,
            "label": group.label,
            "hint": group.hint,
            "choices": [
                {
                    "value": c.value,
                    "label": c.label,
                    "hint": c.hint,
                    "provider": c.provider,
                    "auth_method": c.auth_method,
                    "available": c.available,
                }
                for c in group.choices
            ],
        })
    return result
