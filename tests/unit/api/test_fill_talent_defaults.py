"""Tests for _fill_talent_defaults."""
import pytest
from unittest.mock import patch, MagicMock


class TestFillTalentDefaults:

    @patch("onemancompany.core.config.settings")
    def test_fills_all_missing_fields(self, mock_settings):
        from onemancompany.api.routes import _fill_talent_defaults
        mock_settings.default_llm_model = "test/model"
        mock_settings.default_api_provider = "openai"

        data = {"name": "Test Talent"}
        _fill_talent_defaults(data)
        assert data["llm_model"] == "test/model"
        assert data["api_provider"] == "openai"
        assert data["auth_method"] == "api_key"

    @patch("onemancompany.core.config.settings")
    def test_overrides_existing_fields_with_company_defaults(self, mock_settings):
        from onemancompany.api.routes import _fill_talent_defaults
        mock_settings.default_llm_model = "test/model"
        mock_settings.default_api_provider = "openai"

        data = {"llm_model": "custom/model", "api_provider": "anthropic"}
        _fill_talent_defaults(data)
        assert data["llm_model"] == "test/model"
        assert data["api_provider"] == "openai"
        assert data["auth_method"] == "api_key"

    @patch("onemancompany.core.config.settings")
    def test_preserves_existing_fields_when_talent_config_requested(self, mock_settings):
        from onemancompany.api.routes import _fill_talent_defaults
        mock_settings.default_llm_model = "test/model"
        mock_settings.default_api_provider = "openai"

        data = {"llm_model": "custom/model", "api_provider": "anthropic"}
        _fill_talent_defaults(data, use_talent_llm_config=True)
        assert data["llm_model"] == "custom/model"
        assert data["api_provider"] == "anthropic"
        assert data["auth_method"] == "api_key"

    def test_skips_self_hosted(self):
        from onemancompany.api.routes import _fill_talent_defaults

        data = {"hosting": "self"}
        _fill_talent_defaults(data)
        assert "llm_model" not in data
        assert "api_provider" not in data

    @patch("onemancompany.core.config.settings")
    def test_fills_empty_string_fields(self, mock_settings):
        from onemancompany.api.routes import _fill_talent_defaults
        mock_settings.default_llm_model = "test/model"
        mock_settings.default_api_provider = "openai"

        data = {"llm_model": "", "api_provider": ""}
        _fill_talent_defaults(data)
        assert data["llm_model"] == "test/model"
        assert data["api_provider"] == "openai"


# ---------------------------------------------------------------------------
# hosting 兜底 —— 2026-12-01 19:11 线上事故回归
#
# 真实请求 batch_id=94009e03 的日志：
#   [hiring] Talent 'c1' profile is missing required fields: hosting.
#   [hiring] Background batch hire completed: 0 hired, 1 failed
#
# 上面那些用例都在断言 llm_model / api_provider / auth_method，唯独没有人
# 断言 hosting —— 而 _TALENT_REQUIRED_FIELDS == ["hosting"]。Talent Market
# 下发的候选（id 是 uuid、talent_id 是 slug）没有本地 profile，走 candidate
# 数据那条分支，天然不带 hosting，于是每一次招聘都栽在最后一步。
# ---------------------------------------------------------------------------


def _bare(**over) -> dict:
    """模拟 Talent Market 下发的候选：只有 id/name/role，没有任何 LLM 配置。"""
    d = {"id": "tm-uuid-0001", "talent_id": "e2e-probe", "name": "E2E Probe", "role": "Test Engineer"}
    d.update(over)
    return d


class TestHostingFallback:

    @patch("onemancompany.core.config.settings")
    def test_fills_missing_hosting(self, mock_settings):
        """核心修复点。"""
        from onemancompany.api.routes import _fill_talent_defaults

        mock_settings.default_llm_model = "test/model"
        mock_settings.default_api_provider = "openai"

        data = _bare()
        _fill_talent_defaults(data)
        assert data["hosting"] == "company"

    @patch("onemancompany.core.config.settings")
    def test_filled_hosting_is_plain_string(self, mock_settings):
        """必须是 'company' 字面量，不能是 HostingMode.COMPANY —— 否则写进
        profile.yaml 会变成枚举的 repr，执行器认不出来。"""
        from onemancompany.api.routes import _fill_talent_defaults

        mock_settings.default_llm_model = "test/model"
        mock_settings.default_api_provider = "openai"

        data = _bare()
        _fill_talent_defaults(data)
        assert type(data["hosting"]) is str
        assert data["hosting"] == "company"

    @patch("onemancompany.core.config.settings")
    def test_missing_hosting_clears_required_fields(self, mock_settings):
        """补完之后必填校验必须干净 —— 这就是「0 hired 1 failed」的判据。"""
        from onemancompany.api.routes import _check_talent_required_fields, _fill_talent_defaults

        mock_settings.default_llm_model = "test/model"
        mock_settings.default_api_provider = "openai"

        data = _bare()
        _fill_talent_defaults(data)
        assert _check_talent_required_fields(data) == []

    @patch("onemancompany.core.config.settings")
    def test_explicit_company_kept(self, mock_settings):
        from onemancompany.api.routes import _fill_talent_defaults

        mock_settings.default_llm_model = "test/model"
        mock_settings.default_api_provider = "openai"

        data = _bare(hosting="company")
        _fill_talent_defaults(data)
        assert data["hosting"] == "company"

    def test_remote_hosting_untouched(self):
        from onemancompany.api.routes import _fill_talent_defaults

        data = _bare(hosting="remote")
        _fill_talent_defaults(data)
        assert data["hosting"] == "remote"

    def test_openclaw_not_overwritten(self):
        """openclaw 是已知托管模式，不该被兜底逻辑覆盖成 company。"""
        from onemancompany.api.routes import _fill_talent_defaults

        data = _bare(hosting="openclaw")
        _fill_talent_defaults(data)
        assert data["hosting"] == "openclaw"


class TestRequiredFields:

    def test_full_profile_passes(self):
        from onemancompany.api.routes import _check_talent_required_fields

        full = {"hosting": "company", "llm_model": "m", "api_provider": "p", "auth_method": "api_key"}
        assert _check_talent_required_fields(full) == []

    def test_company_hosted_needs_llm_config(self):
        """公司托管光有 hosting 不够 —— 但这三项 _fill_talent_defaults 会补。"""
        from onemancompany.api.routes import _check_talent_required_fields

        assert set(_check_talent_required_fields({"hosting": "company"})) == {
            "llm_model", "api_provider", "auth_method",
        }

    def test_self_hosted_needs_no_llm_config(self):
        from onemancompany.api.routes import _check_talent_required_fields

        assert _check_talent_required_fields({"hosting": "self"}) == []

    @pytest.mark.parametrize("bad", ["", None])
    def test_empty_hosting_reported(self, bad):
        from onemancompany.api.routes import _check_talent_required_fields

        assert "hosting" in _check_talent_required_fields({"hosting": bad})
