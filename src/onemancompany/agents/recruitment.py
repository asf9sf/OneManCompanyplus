"""Recruitment — candidate search and shortlist management.

Extracted from hr_agent.py. Contains:
- Talent-to-candidate conversion
- TalentMarketClient (MCP SSE connection to cloud talent market)
- search_candidates / list_open_positions LangChain tools
- Pending candidate state for CEO selection
"""

from __future__ import annotations

import asyncio
import json
import random
import re as _re
from contextlib import AsyncExitStack
from langchain_core.tools import tool
from mcp import ClientSession

from pydantic import BaseModel, Field
from typing import Literal
from loguru import logger

from onemancompany.core import store as _store
from onemancompany.core.config import load_app_config
from onemancompany.core.models import EventType, HostingMode

# --- Pydantic models (migrated from talent_market/boss_online.py) ---

RoleType = Literal["Engineer", "Designer", "Analyst", "DevOps", "QA", "Marketing"]

SpriteType = Literal[
    "employee_blue", "employee_red", "employee_green",
    "employee_purple", "employee_orange",
]


class CandidateSkill(BaseModel):
    """A skill the candidate possesses."""
    name: str = Field(description="Skill identifier")
    description: str = Field(description="Human-readable skill description")
    code: str = Field(default="", description="Example code snippet")


class CandidateTool(BaseModel):
    """A tool the candidate can operate."""
    name: str = Field(description="Tool identifier")
    description: str = Field(description="What the tool does")
    code: str = Field(default="", description="Example code snippet")


class CandidateProfile(BaseModel):
    """Full candidate profile returned by talent market search."""
    id: str = Field(description="Talent package ID")
    name: str = Field(description="Talent name")
    role: RoleType = Field(description="Primary role")
    experience_years: int = Field(ge=0, le=30, description="Years of experience")
    personality_tags: list[str] = Field(description="Personality traits")
    system_prompt: str = Field(description="LLM persona prompt")
    skill_set: list[CandidateSkill] = Field(description="Skills")
    tool_set: list[CandidateTool] = Field(description="Tools")
    sprite: SpriteType = Field(description="Pixel art avatar type")
    llm_model: str = Field(description="LLM model")
    jd_relevance: float = Field(ge=0.0, le=1.0, description="JD match score")
    remote: bool = Field(default=False)
    talent_id: str = Field(default="")
    cost_per_1m_tokens: float = Field(default=0.0)
    hiring_fee: float = Field(default=0.0)
    api_provider: str = Field(default="openrouter")
    temperature: float = Field(default=0.7, ge=0.0, le=2.0)
    hosting: str = Field(default="company")
    auth_method: str = Field(default="api_key")


class HireRequest(BaseModel):
    """Request to hire a candidate from a shortlist batch."""
    batch_id: str = Field(description="Batch ID from the shortlist")
    candidate_id: str = Field(description="ID of the selected candidate")
    nickname: str = Field(default="", description="Optional nickname")
    use_talent_llm_config: bool = Field(
        default=False,
        description="When true, preserve the talent's provider/model instead of company defaults",
    )


class InterviewRequest(BaseModel):
    """Request to interview a candidate."""
    question: str = Field(description="The interview question text")
    candidate: CandidateProfile = Field(description="Full candidate profile")
    images: list[str] = Field(default_factory=list, description="Optional base64 images")


class InterviewResponse(BaseModel):
    """Response from a candidate interview."""
    candidate_id: str = Field(description="ID of the interviewed candidate")
    question: str = Field(description="The original question")
    answer: str = Field(description="Candidate's answer")

# ===== Pending candidate state (disk-backed) =====

# In-memory dict kept in sync with disk for fast access.
# Writes go through _persist_candidates() which saves to store.
pending_candidates: dict[str, list[dict]] = {}

# batch_id -> {project_id, project_dir}
_pending_project_ctx: dict[str, dict] = {}


def _persist_candidates() -> None:
    """Persist pending_candidates to disk (sync, fire-and-forget async)."""
    import asyncio

    data = {
        "batches": pending_candidates,
        "project_ctx": _pending_project_ctx,
        "search_results": _last_search_results,
        "session_id": _last_session_id,
    }
    try:
        loop = asyncio.get_running_loop()
        loop.create_task(_store.save_candidates("pending", data))
    except RuntimeError:
        # No event loop — write synchronously
        from onemancompany.core.config import DirtyCategory
        from onemancompany.core.store import _write_yaml, COMPANY_DIR
        from onemancompany.core.store import mark_dirty
        path = COMPANY_DIR / "candidates" / "pending.yaml"
        _write_yaml(path, data)
        mark_dirty(DirtyCategory.CANDIDATES)


def _load_candidates_from_disk() -> None:
    """Restore pending_candidates + search cache from disk on startup."""
    global _last_session_id
    data = _store.load_candidates("pending")
    if data:
        restored = data.get("batches", {})
        if restored:
            pending_candidates.update(restored)
        ctx = data.get("project_ctx", {})
        if ctx:
            _pending_project_ctx.update(ctx)
        search = data.get("search_results", {})
        if search:
            _last_search_results.update(search)
        sid = data.get("session_id", "")
        if sid:
            _last_session_id = sid

# candidate_id -> full candidate dict (stashed from last search)
_last_search_results: dict[str, dict] = {}

# session_id from the most recent Talent Market search (used by hire_talents)
_last_session_id: str = ""


def _extract_candidate_id(candidate: dict) -> str:
    """Extract candidate ID from various response formats.

    Handles both local format (flat dict with "id") and
    Talent Market API format (nested talent.profile.id).
    """
    # Flat format (local fallback / already normalized)
    cid = candidate.get("id") or candidate.get("talent_id", "")
    if cid:
        return cid
    # Talent Market nested format: {talent: {profile: {id: ...}, id: ...}}
    talent = candidate.get("talent", {})
    if isinstance(talent, dict):
        cid = talent.get("id", "")
        if not cid:
            profile = talent.get("profile", {})
            if isinstance(profile, dict):
                cid = profile.get("id", "")
    return cid


def _normalize_market_candidate(candidate: dict) -> dict:
    """Normalize a Talent Market API candidate into CandidateProfile-compatible dict.

    Talent Market returns: {talent: {profile: {...}, skills_detail, ...}, score, reasoning}
    We flatten this into the same shape as local candidates.
    """
    talent = candidate.get("talent", {})
    if not isinstance(talent, dict):
        return candidate  # already flat or unknown format

    profile = talent.get("profile", {})
    if not isinstance(profile, dict):
        return candidate

    talent_id = profile.get("id", "")
    sprites = ["employee_blue", "employee_red", "employee_green", "employee_purple", "employee_orange"]

    # Build skill_set from skills_detail
    skill_set = []
    for sd in talent.get("skills_detail", []):
        skill_set.append({
            "name": sd.get("name", ""),
            "description": sd.get("description", sd.get("content_preview", "")[:200]),
            "code": "",
        })

    # Build tool_set from tools_detail
    tool_set = []
    for td in talent.get("tools_detail", []):
        tool_set.append({
            "name": td.get("name", ""),
            "description": td.get("description", ""),
            "code": "",
        })

    llm_model = profile.get("llm_model", "")
    api_provider = profile.get("api_provider", "openrouter")
    cost_per_1m = 0.0
    if llm_model and api_provider == "openrouter":
        try:
            from onemancompany.core.model_costs import compute_salary
            cost_per_1m = compute_salary(llm_model)
        except Exception as exc:
            logger.debug("Could not compute salary for {}: {}", llm_model, exc)

    return {
        "id": talent_id,
        "name": profile.get("name", talent_id),
        "role": profile.get("role", "Engineer"),
        "experience_years": 3,
        "personality_tags": profile.get("personality_tags", []),
        "system_prompt": profile.get("system_prompt_template", ""),
        "skill_set": skill_set,
        "tool_set": tool_set,
        "sprite": random.choice(sprites),
        "llm_model": llm_model,
        "temperature": profile.get("temperature", 0.7),
        "image_model": profile.get("image_model", ""),
        "jd_relevance": candidate.get("score", 1.0),
        "remote": profile.get("remote", False),
        "talent_id": talent_id,
        "api_provider": api_provider,
        "hosting": profile.get("hosting", HostingMode.COMPANY.value),
        "auth_method": profile.get("auth_method", "api_key"),
        "cost_per_1m_tokens": round(cost_per_1m, 2),
        "hiring_fee": float(profile.get("hiring_fee", 0.0)),
        # Preserve raw data for hire flow
        "description_md": talent.get("description_md", ""),
        "source_repo": talent.get("source_repo", ""),
        "dir_name": talent.get("dir_name", ""),
    }


def _talent_to_candidate(talent: dict) -> dict:
    """Convert a talent profile.yaml dict into a CandidateProfile-compatible dict."""
    from onemancompany.core.config import load_talent_skills, load_talent_tools

    talent_id = talent.get("id", "unknown")
    skill_names = talent.get("skills", [])
    tool_names = load_talent_tools(talent_id)
    skill_contents = load_talent_skills(talent_id)

    # Build skill_set with content from markdown files
    skill_set = []
    for i, name in enumerate(skill_names):
        content = skill_contents[i] if i < len(skill_contents) else ""
        skill_set.append({
            "name": name,
            "description": content[:200] if content else f"{name} skill",
            "code": "",
        })

    # Build tool_set from manifest
    tool_set = [{"name": t, "description": f"{t} tool", "code": ""} for t in tool_names]

    sprites = ["employee_blue", "employee_red", "employee_green", "employee_purple", "employee_orange"]

    # Compute cost per 1M tokens
    llm_model = talent.get("llm_model", "")
    api_provider = talent.get("api_provider", "openrouter")
    cost_per_1m = 0.0
    if llm_model and api_provider == "openrouter":
        from onemancompany.core.model_costs import compute_salary
        cost_per_1m = compute_salary(llm_model)

    return {
        "id": talent_id,
        "name": talent.get("name", talent_id),
        "role": talent.get("role", "Engineer"),
        "experience_years": 3,
        "personality_tags": talent.get("personality_tags", []),
        "system_prompt": talent.get("system_prompt_template", ""),
        "skill_set": skill_set,
        "tool_set": tool_set,
        "sprite": random.choice(sprites),
        "llm_model": llm_model,
        "temperature": talent.get("temperature", 0.7),
        "image_model": talent.get("image_model", ""),
        "jd_relevance": 1.0,
        "remote": talent.get("remote", False),
        "talent_id": talent_id,
        "api_provider": api_provider,
        "hosting": talent.get("hosting", HostingMode.COMPANY.value),
        "auth_method": talent.get("auth_method", "api_key"),
        "cost_per_1m_tokens": round(cost_per_1m, 2),
        "hiring_fee": float(talent.get("hiring_fee", 0.0)),
    }


# ---------------------------------------------------------------------------
# Talent Market MCP client
# ---------------------------------------------------------------------------


class TalentMarketClient:
    """SSE-based MCP client for the cloud Talent Market service."""

    def __init__(self) -> None:
        self._session: ClientSession | None = None
        self._stack: AsyncExitStack | None = None
        self._api_key: str = ""
        self._url: str = ""

    async def connect(self, url: str, api_key: str) -> None:
        """Establish an SSE connection to the Talent Market MCP server."""
        if self._session is not None:
            return
        from mcp.client.sse import sse_client

        stack = AsyncExitStack()
        headers = {"Authorization": f"Bearer {api_key}"}
        read, write = await stack.enter_async_context(sse_client(url=url, headers=headers))
        session = await stack.enter_async_context(ClientSession(read, write))
        await session.initialize()
        self._session = session
        self._stack = stack
        self._api_key = api_key
        self._url = url
        logger.info("Connected to Talent Market at {}", url)

    async def disconnect(self) -> None:
        """Tear down the MCP connection."""
        if self._session is None:
            return
        stack = self._stack
        self._session = None
        self._stack = None
        self._api_key = ""
        if stack:
            await stack.aclose()
        logger.info("Talent Market disconnected")

    @property
    def connected(self) -> bool:
        """Return True if an active session exists."""
        return self._session is not None

    async def _call(self, tool_name: str, _retry: bool = True, **kwargs) -> dict:
        """Invoke an MCP tool, auto-injecting the API key. Auto-reconnects on connection error."""
        if not self._session:
            if self._url and self._api_key and _retry:
                logger.info("[TalentMarket] Not connected, auto-connecting before call...")
                await self._reconnect()
            if not self._session:
                raise RuntimeError("Not connected to Talent Market")
        kwargs["api_key"] = self._api_key
        logger.debug("[TalentMarket] calling tool={} args={}", tool_name,
                     {k: v[:30] + "..." if isinstance(v, str) and len(v) > 30 else v for k, v in kwargs.items() if k != "api_key"})
        try:
            result = await self._session.call_tool(tool_name, arguments=kwargs)
        except Exception as e:
            if not _retry:
                raise
            logger.warning("[TalentMarket] call failed ({}), reconnecting and retrying...", e)
            await self._reconnect()
            return await self._call(tool_name, _retry=False, **kwargs)
        logger.debug("[TalentMarket] result content blocks: {}", len(result.content))
        for item in result.content:
            try:
                parsed = json.loads(item.text)
            except (json.JSONDecodeError, AttributeError):
                logger.debug("Skipping unparseable MCP content block: {}", getattr(item, 'text', '')[:200])
                continue
            if isinstance(parsed, dict):
                logger.debug("[TalentMarket] parsed response keys={}, roles_count={}", list(parsed.keys())[:10], len(parsed.get("roles", [])))
                return parsed
        logger.warning("[TalentMarket] No dict found in response, raw content: {}",
                      [getattr(item, 'text', '')[:200] for item in result.content])
        return {}

    async def _reconnect(self) -> None:
        """Tear down stale connection and reconnect."""
        url = self._url
        api_key = self._api_key
        try:
            await self.disconnect()
        except Exception:
            self._session = None
            self._stack = None
        if url and api_key:
            await self.connect(url, api_key)
            logger.info("[TalentMarket] auto-reconnected")

    async def search(self, job_description: str, *, use_ai: bool | None = None) -> dict:
        """Search for candidates matching a job description.

        Args:
            job_description: The job requirements text.
            use_ai: Override AI search setting. None = read from config.
        """
        if use_ai is None:
            use_ai = load_app_config().get("talent_market", {}).get("use_ai_search", False)
        return await self._call("search_candidates", job_description=job_description, use_ai=use_ai)

    async def list_available(self, role: str = "", skills: str = "", page: int = 1, page_size: int = 20) -> dict:
        """List available talents with optional filters."""
        return await self._call("list_available_talents", role=role, skills=skills, page=page, page_size=page_size)

    async def list_my_talents(self) -> dict:
        """List talents owned by the current account."""
        return await self._call("list_my_talents")

    async def get_info(self, talent_id: str) -> dict:
        """Get detailed info for a talent."""
        return await self._call("get_talent_info", talent_id=talent_id)

    async def get_cv(self, talent_id: str) -> dict:
        """Get the CV/resume for a talent."""
        return await self._call("get_talent_cv", talent_id=talent_id)

    async def hire(self, talent_ids: list[str], session_id: str = "") -> dict:
        """Hire one or more talents."""
        args: dict = {"talent_ids": talent_ids}
        if session_id:
            args["session_id"] = session_id
        return await self._call("hire_talents", **args)

    async def onboard(self, talent_id: str) -> dict:
        """Onboard a hired talent."""
        return await self._call("onboard_talent", talent_id=talent_id)


talent_market = TalentMarketClient()


async def start_talent_market() -> None:
    """Connect to the Talent Market MCP server using config.yaml settings."""
    tm_config = load_app_config().get("talent_market", {})
    logger.debug("[recruitment] talent_market config: {}", {k: v[:8] + "..." if k == "api_key" and v else v for k, v in tm_config.items()})
    url = tm_config.get("url", "https://api.one-man-company.com/mcp/sse")
    api_key = tm_config.get("api_key", "")
    if not api_key:
        logger.warning("Talent Market API key not configured — skipping connection")
        return
    logger.info("[recruitment] Connecting to Talent Market at {} ...", url)
    await talent_market.connect(url, api_key)


async def stop_talent_market() -> None:
    """Disconnect from the Talent Market MCP server."""
    await talent_market.disconnect()


# 英文岗位动作词：出现这些词的 JD 是在描述"要干什么活"，
# 而不是"在什么题材上"。用于英文 JD 的权重判定。
_ROLE_VERBS = frozenset({
    "review", "reviews", "reviewing", "reviewed", "audit", "verify", "validate",
    "test", "testing", "check", "inspect", "evaluate", "assess", "grade",
    "debug", "fix", "repair", "troubleshoot", "refactor",
    "design", "designing", "develop", "developing",
    "implement", "implementing", "code", "coding", "program", "programming",
    "write", "writing", "wrote", "draft", "drafting",
    "research", "analyze", "analyzing", "analysis", "investigate",
    "plan", "planning", "spec", "specify",
    "survey", "synthesize", "summarize",
    "translate", "typeset", "illustrate",
})
# 注意 build 被排除在岗位动词之外，原因：
#   "review this game build for release" 里 build 是名词（构建产物），
#   把它当岗位动作词会把 godogen 的 role "Game Engineer" 之外再送分。
#   真正要"开发"时用户会说 develop / implement / 写代码。


def _looks_like_role_word(word: str) -> bool:
    """[PATCH] 判断一个英文词是否为"岗位动作词"。

    只做极简词干归一（去掉 ing/ed/s/es 再看，以及补回 e）。
    不做 Porter stemming —— 全量词干化会把 arts→art、games→game 这类
    领域词也混进岗位词里，反而破坏权重分层。
    """
    w = (word or "").lower().strip()
    if not w:
        return False
    if w in _ROLE_VERBS:
        return True
    for suf in ("ing", "ed", "es", "s"):
        if w.endswith(suf) and len(w) - len(suf) >= 3:
            stem = w[: -len(suf)]
            if stem in _ROLE_VERBS or (stem + "e") in _ROLE_VERBS:
                return True
    return False


def _local_relevance(job_description: str, profile: dict, skill_texts: list[str]) -> float:
    """[PATCH] 本地 talent 的相关性打分。

    之前 _local_fallback_search 只是把本地 talent 按目录名排序全塞给 HR，
    不做任何匹配 —— 结果 HR 招"全栈工程师"时，排第一的可能是 bug-fixer。
    这里做一个轻量的关键词打分，让最合适的排前面。

    打分维度：岗位名 / 描述 / 技能名 / 技能正文 / 性格标签。
    """
    jd = (job_description or "").lower()
    if not jd:
        return 0.0

    # ── 中英对照词表 ──────────────────────────────────────────────
    # 中文 JD 一个英文词都命中不了，所以必须做中→英映射。但这里有个关键区分：
    #
    #   岗位意图词（_ROLE_ZH2EN）：决定"这个人是干什么的"
    #       → 审查 / 验收 / 设计 / 开发 / 写作 / 分析
    #   领域交付物词（_DOMAIN_ZH2EN）：决定"在什么题材或产物上干"
    #       → 游戏 / 网站 / 论文 / PPT / 视觉
    #
    # 为什么必须分开？因为两类词给的权重完全不同。
    # 反例（修复前）：JD = "审查这个游戏版本能不能上线"
    #   「游戏」被映射成 "game engineer"，而 godogen 的 role 恰好是
    #   "Game Engineer" → 命中 role 字段拿满 5.0 分，直接冲到第一；
    #   真正干"审查"这活的 game_product_reviewer 只有 3.75 分排第二。
    # 领域对 ≠ 岗位对。领域词可以帮同岗位的候选区分题材，但不能决定身份。
    _ROLE_ZH2EN = {
        # ── 长词优先 ──
        # 中文长词必须排在短词前面理解，否则「文献综述」会被拆成
        # 「文献」+「综述」两个领域/弱词，反而打不过 report-expert 的
        # academic + report 组合。这里显式给长词一个强岗位信号。
        "文献综述": "survey synthesis reviewer",
        "系统综述": "survey synthesis reviewer",
        "综述": "survey synthesis review",
        # 质量 / 审查
        "审查": "review reviewer audit qa", "审核": "review audit qa",
        "评审": "review reviewer", "评测": "review evaluator",
        "验收": "qa verifier verify acceptance", "测试": "qa test tester verifier",
        "质量": "qa quality", "校对": "proofread verify",
        "核对": "verify check", "验证": "verify validate", "检查": "check inspect",
        "把关": "review qa verify",
        "查错": "debug bug", "修bug": "debug bug fix", "修复": "fix bug",
        "bug": "debug bug fix",
        # 需求 / 产品 / 研究
        "需求": "requirement analyst", "分析": "analyst analysis",
        "规划": "plan planning",
        "路线图": "plan roadmap product",
        "调研": "research analyst report",
        # 「竞品」特指市场同类产品分析，产出是分析报告，不是学术文献综述。
        # 单独给 report / writer 信号，否则「整理一份竞品调研」会被
        # literature-surveyor（Researcher，靠 research 命中 role）抢走。
        "竞品": "research analyst report writer",
        # 「实验」原映射 "experiment research" 里的 research 会被
        # literature-surveyor / literature-researcher 吃掉，真正跑实验的
        # experiment-runner 反而只有 3 分。改成专属词，不吃 research。
        "实验": "experiment runner experimentcode batch",
        "评估": "evaluate assess review",
        "用户": "user research analyst",
        # 工程
        "工程师": "engineer", "开发": "engineer developer", "程序员": "engineer",
        # 「实现 / 代码」是明确的编码动作，用来把"写实验代码"从
        # "跑实验"（experiment-runner）区分开，归给 experiment-code-writer。
        "实现": "implement code engineer experimentcode",
        "代码": "code engineer implement experimentcode",
        "架构": "architect", "重构": "refactor engineer",
        "脚本": "script engineer", "自动化": "automation engineer",
        "优化": "optimize engineer", "性能": "performance optimize",
        "安全": "security audit", "漏洞": "vulnerability security",
        "渗透": "penetration security", "加固": "harden security",
        "数据库": "database engineer", "查询": "query database",
        "慢": "performance optimize", "卡顿": "performance optimize",
        "接口": "api engineer", "部署": "deploy devops",
        "爬虫": "crawler engineer", "运维": "devops operations",
        # 内容 / 演示
        # [PATCH] 音视频 / 试玩 / 学术排版类岗位词。
        # 新装的 av-producer / human_playtester / paper-writer 在中文 JD 下
        # 全库得 0 分（词表没这些词），等于按目录名随机招人。
        "配乐": "music bgm audio producer", "配音": "tts voice audio producer",
        "配乐和配音": "music bgm tts voice audio producer",
        "音效": "audio sound producer", "剪辑": "video editor producer",
        # 「试玩」必须只映射专属词。原来映射成 "playtest qa test feedback"
        # 里的 qa/test 会被 qa-verifier 的 7 个 QA 标签全部吃掉（9.5 分），
        # 把真正做真人试玩的 human_playtester（8.4 分）压下去。
        "试玩": "playtest playtester human bridge",
        "真人": "human playtest user", "反馈": "feedback review evaluate",
        "latex": "latex typesetting",
        "小说": "novel writer story narrative",
        "设定": "memory consistency story",
        # 「写 / 撰写 / 编写」是交付动作，不是题材。
        # 反例（修复前）：JD = "写一份研究报告" 只有「研究」一个词能命中，
        #   autoresearch（AI Engineer，技能名含 research）拿 3.0 分反超
        #   report-expert（技能名含 report）的 1.8 分。加上动作词后，
        #   report-expert 的 writer 身份标签才被正确识别。
        #
        # 但「写」这个单字太宽泛 —— "写个 Python 脚本" 也会命中，
        # 把 report-expert 顶到第一位（实测 5.21 分）。所以：
        #   撰写 / 编写 / 写作 → 强信号（明确是文书写作）
        #   写                → 弱信号，只在没有更强证据时起作用
        "写作": "writer writing", "撰写": "writer writing", "编写": "writer writing",
        "文案": "writer copy",
        "排版": "layout typesetting", "翻译": "translate translator",
        # 视觉
        "设计": "designer design", "美化": "designer design",
        # 管理
        "助理": "assistant", "客服": "support",
    }
    _DOMAIN_ZH2EN = {
        # 工程产物
        "全栈": "fullstack", "前端": "frontend", "后端": "backend",
        "网站": "website web", "网页": "webpage website", "官网": "website",
        "落地页": "landing website", "小程序": "miniapp app",
        "应用": "app application", "app": "app", "系统": "system",
        # 游戏
        "游戏": "game", "小游戏": "game",
        "可玩性": "gameplay playable", "上线": "release", "完成度": "completeness",
        # 学术 / 内容产物
        "论文": "paper academic", "学术": "academic", "引用": "citation",
        "文献": "literature", "报告": "report", "研报": "report", "文档": "document",
        "研究": "research", "调研": "research",
        "书籍": "book", "小说": "novel story", "剧本": "script story",
        # 「文章 / 周报 / 总结 / 纪要」都是文书类交付物。
        # 不补这些词的话，"写一篇深度文章" 会让所有 talent 得 0 分，
        # 排序完全随机 —— HR 等于瞎选，这是最糟的一类空转。
        "文章": "article report writer",
        "周报": "report writer summary",
        "日报": "report writer summary",
        "月报": "report writer summary",
        "总结": "report summary writer",
        "纪要": "report summary writer",
        "方案": "plan document report",
        "说明书": "document manual writer",
        "手册": "document manual writer",
        # 演示
        "ppt": "ppt presentation", "幻灯片": "presentation deck",
        "汇报": "presentation deck", "演示": "presentation deck",
        # 视觉产物
        "视觉": "visual art", "风格": "style direction", "美术": "art visual",
        "界面": "ui interface", "海报": "poster", "插画": "illustration",
        "立绘": "character art", "概念图": "concept art character",
        "图标": "icon", "图": "image graphic",
        # 数据
        "数据": "data", "统计": "statistics data", "表格": "sheet table",
        # 其他
        "自动化": "automation", "运维": "devops operations",
    }

    # 展开成 (token, is_role_intent) 集合。用集合去重：
    # 中文长词（文献综述）和短词（文献/综述）会同时命中，重复计分会虚高。
    _tokens: dict[str, bool] = {}
    for zh, en in _ROLE_ZH2EN.items():
        if zh in jd:
            for tk in en.split():
                _tokens[tk] = True          # 岗位意图词
    for zh, en in _DOMAIN_ZH2EN.items():
        # 已经被岗位词标记过的，保持岗位身份（岗位优先）
        if zh in jd:
            for tk in en.split():
                _tokens.setdefault(tk, False)

    # 通用角色词：几乎每个 talent 都有，命中它们区分度极低。
    # 如果不降权，"开发一个网站"会让 AI Engineer / Bug Fixer 拿一样的 role 分，
    # 结果就是平局，排序等于没做。
    # 注意：必须在 token 展开之前定义 —— 英文 JD 分支要用它判断权重。
    _GENERIC = frozenset({
        "engineer", "developer", "analyst", "manager", "assistant", "agent",
        "writer", "designer", "specialist", "expert", "researcher", "architect",
    })

    # role 短名补全表：有些 talent 的 role 只写了缩写（qa / qc / pm），
    # 单个 token 匹配时覆盖面太窄。这里把它展开成同义族。
    #
    # 只补"该缩写本身含义就是这些"的词，不要把整个领域的词都塞进来。
    # 反例：「qa」→ 加 review 是错的 —— role "QA Engineer" 会因此把 JD 里的
    # review 当成 role 命中拿 5.0，压过真正把 review 写进 personality_tags
    # 的 qa-verifier。
    _ROLE_ALIAS = {
        "qa": {"qa", "quality", "test", "tester", "verification"},
        "qc": {"qc", "quality", "check"},
        "pm": {"pm", "product"},
        "ui": {"ui", "interface"},
        "ux": {"ux", "experience"},
    }

    # 用户直接写英文 JD 时（"build a website" / "review the game"），
    # 上面两张中文表一个都命中不了。这里把原始英文词也纳入，
    # 并做极简词干归一（reviewing→review、designed→design）。
    _STOP = frozenset({
        "the", "a", "an", "and", "or", "for", "with", "this", "that", "you", "your",
        "our", "please", "help", "make", "need", "want", "can", "will", "to", "of",
        "in", "on", "at", "is", "are", "be", "it", "we", "me", "my", "some", "do",
    })
    for raw in _re.split(r"[^a-z0-9]+", jd):
        if len(raw) < 3 or raw in _STOP:
            continue
        _tokens.setdefault(raw, raw not in _GENERIC and _looks_like_role_word(raw))

    # 分层打分：不同字段的"身份权重"不一样。
    # 技能正文（skill_texts）动辄几十万字，命中一次就给高分会让
    # 内容冗长的 talent 无脑排第一（实测 autoresearch 会抢走 PPT/游戏 的活）。
    # 所以身份字段给足权重，正文只做微弱加分。
    role_txt = str(profile.get("role", "")).lower()
    name_txt = str(profile.get("name", "")).lower()
    desc_txt = str(profile.get("description", "")).lower()
    skills_txt = " ".join(str(x) for x in (profile.get("skills") or [])).lower()
    tags_txt = " ".join(str(x) for x in (profile.get("personality_tags") or [])).lower()
    # 正文只取每个技能的前 600 字（足够判断主题，又不会被长文带偏）
    body_txt = " ".join((s or "")[:600] for s in (skill_texts or [])).lower()

    score = 0.0
    # 全部按"词"切分后做集合判断，不用子串 in。
    # 子串匹配会制造大量误伤 —— 实测：
    #   JD 含 "research" → token in name 命中 "autoresearch"（名字里恰好有
    #   这个子串），把 AI Engineer 顶到第一位；
    #   JD 含 "art" 会命中 "part" / "start"。
    # 技能名用连字符/下划线分隔（product-reviewer / academic-report-one-shot），
    # 所以分隔符要把 - 和 _ 也算进去。
    _SEP = r"[\s/,&+\-_\.]+"

    # ── 单词匹配工具 ────────────────────────────────────────────
    # 需要处理的词形问题：JD 里写 survey，包名却是 "Literature Surveyor Pro"；
    # JD 里写 design，包名是 "Presentation Designer"。
    #
    # 先试过完整词干归一（去 or/er/ing/tion/al/ic…再补回 e），结果太激进：
    #   research → resear、quality → qual、report → repor
    #   这些假词根互相碰撞，把「审核代码质量」判给了 game_product_reviewer。
    #
    # 改用保守的**双向前缀匹配**：只要一方是另一方的前缀且长度 >= 4 就算命中。
    #   survey   ⊂ surveyor    ✅
    #   design   ⊂ designer    ✅
    #   research ⊂ researcher  ✅
    #   art      ⊄ part        ✅（长度不足 4 / 非前缀）
    # 这样既能吸收常见派生词，又不会造出无意义的假词根。
    _MIN_PREFIX = 4

    def _hit(token: str, word_set: set[str]) -> bool:
        if token in word_set:
            return True
        if len(token) < _MIN_PREFIX:
            return False
        for w in word_set:
            if len(w) >= _MIN_PREFIX and (w.startswith(token) or token.startswith(w)):
                return True
        return False

    _role_words = set(_re.split(_SEP, role_txt))
    # role 缩写展开：role 写 "QA" 时，把 quality/test/verify/review 都视作
    # 命中 role（但只对真正以该缩写为角色的包生效，不是全局放宽）。
    for _alias_key, _alias_set in _ROLE_ALIAS.items():
        if _alias_key in _role_words:
            _role_words |= _alias_set
    _tags_words = set(_re.split(_SEP, tags_txt))
    _skills_words = set(_re.split(_SEP, skills_txt))
    _name_words = set(_re.split(_SEP, name_txt))

    # ── 边际收益递减 ────────────────────────────────────────────
    # 同一个字段里命中多个词，只有第一个拿全额，其余打 3 折。
    #
    # 为什么必须这样？因为是按 token 累加计分的，一个"堆满关键词"的包会
    # 单靠词数取胜，压过语义精准的包。实测反例：
    #   JD = "帮我做一次系统的文献综述，要找论文并核对引用"
    #   qa-verifier 的 personality_tags 是
    #     ['qa','test','verify','quality','review','acceptance','check']
    #   —— 7 个词基本把 QA 领域的词全枚举了一遍，其中 verify / check
    #   被「核对」命中，白拿 6.0 分；
    #   而真正该选的 literature-surveyor 只有 literature / citation 两个
    #   领域词命中，约 3 分。结果干"核对代码"活的压过了干"核对引用"活的。
    #
    # 打 3 折后，qa-verifier 的标签得分变成 3.0 + 0.3*3.0 = 3.9，
    # 不再靠关键词数量取胜；而语义精准的包命中一个就够用。
    _field_hits: dict[str, list[float]] = {
        "role": [], "tags": [], "name": [], "skills": [], "desc": [], "body": [],
    }

    for token, is_role_intent in _tokens.items():
        if len(token) < 2:
            continue
        # 三层权重：
        #   1) 通用角色词（engineer/writer…）0.25 —— 人人都有的词，区分度低
        #   2) 领域/产物词（game/paper/ppt/visual…）0.6 —— 能帮同岗区分题材，
        #      但不能单独决定"这人是干什么的"
        #   3) 岗位意图词（review/qa/design/develop…）1.0 —— 真正的身份信号
        if token in _GENERIC:
            _w = 0.25
        elif is_role_intent:
            _w = 1.0
        else:
            _w = 0.6

        # 每个 token 只记到"最强的那一个字段"，不重复计分。
        if _hit(token, _role_words):
            # role 字段命中要区分是"岗位核心词"还是"题材修饰词"。
            # role 是 "Academic Writer" / "QA Engineer" / "Game Engineer"
            # 这种「题材 + 岗位」结构：
            #   writer / engineer / qa / designer  → 岗位核心，5.0
            #   academic / game / visual            → 题材修饰，5.0 * 0.55
            # 如果一视同仁，"文献综述"里 paper/academic 命中 report-expert 的
            # role 能拿满分 5.0，反超真正干这活的 literature-surveyor
            # （它的 role 只是 Researcher，survey 只能命中技能名）。
            _role_core = token not in _GENERIC and is_role_intent
            if _role_core:
                _field_hits["role"].append(5.0 * _w)
            else:
                _field_hits["role"].append(5.0 * _w * 0.55)
        elif _hit(token, _tags_words):
            _field_hits["tags"].append(3.0 * _w)
        elif _hit(token, _name_words):
            # 包名单独给高权重 —— 它是作者精心起的招牌
            # （"Report Expert" / "PPT Expert"），比内部技能文件名更有身份含义。
            _field_hits["name"].append(3.0 * _w)
        elif _hit(token, _skills_words):
            _field_hits["skills"].append(2.0 * _w)
        elif token in desc_txt:
            # 描述权重压得很低：它是最容易被"广撒网"写法污染的地方。
            # general-assistant 的 description 写了 "suitable for research,
            # writing, code analysis"，一句话覆盖大半岗位。
            _field_hits["desc"].append(0.8 * _w)
        elif token in body_txt:
            _field_hits["body"].append(0.5 * _w)

    for _hits in _field_hits.values():
        if not _hits:
            continue
        _hits.sort(reverse=True)
        score += _hits[0] + 0.3 * sum(_hits[1:])

    # 技能数量归一化：技能多的 talent 天然更容易被命中（autoresearch 有 10 个
    # 技能，光 debug/fix 两个单词就白拿 6 分，把真正的 bug-fixer 压下去了）。
    # 这里用对数衰减而不是线性衰减 —— 46 个技能的 product-manager-skills 是
    # 真正的高质量包，不能被一刀切压没。
    _n = len(profile.get("skills") or [])
    if _n > 3:
        from math import log as _log
        score *= 1.0 / (1.0 + 0.12 * _log(_n - 2))
    return score


def _local_fallback_search(job_description: str) -> dict:
    """Search local talent packages as a fallback when Talent Market is unavailable."""
    from onemancompany.core.config import (
        list_available_talents, load_talent_profile, load_talent_skills,
    )

    talents = list_available_talents()
    scored = []
    for t in talents:
        profile = load_talent_profile(t["id"])
        if not profile:
            continue
        # [PATCH] 按 JD 相关度排序，最合适的排前面
        s = _local_relevance(job_description, profile, load_talent_skills(t["id"]))
        scored.append((s, profile))
    scored.sort(key=lambda x: -x[0])

    candidates = [_talent_to_candidate(p) for _, p in scored]
    return {
        "type": "individual",
        "summary": "本地人才库",
        "roles": [{"role": "可选人才", "description": job_description, "candidates": candidates}],
    }


def _normalize_api_response(resp: dict) -> dict:
    """Normalize Talent Market API response to expected format.

    The API may return {results: [...]} instead of {roles: [...]}.
    Convert to {roles: [{role: "...", candidates: [...]}]} format.
    """
    if resp.get("roles"):
        return resp  # Already in expected format
    results = resp.get("results")
    if isinstance(results, list) and results:
        # "results" is a flat list of candidates or a list of role groups
        if results and isinstance(results[0], dict) and "candidates" in results[0]:
            # Already role-grouped: [{role: ..., candidates: [...]}, ...]
            resp["roles"] = results
        else:
            # Flat candidate list — wrap in a single role group
            resp["roles"] = [{"role": "General", "candidates": results}]
        logger.debug("[recruitment] Normalized API response: 'results' → 'roles' ({} entries)", len(resp["roles"]))
    return resp


def _is_error_response(grouped: dict) -> str:
    """Check if a Talent Market response is an error. Returns error message or empty string."""
    if "error" in grouped:
        err = grouped["error"]
        return err.get("message", str(err)) if isinstance(err, dict) else str(err)
    if grouped.get("status") == "error":
        return grouped.get("message", "Unknown error")
    return ""


@tool
async def search_candidates(job_description: str) -> dict:
    """Search for candidates matching a job description.
    Uses Talent Market API when connected (and mode=remote), falls back to local talent packages.

    Args:
        job_description: The job requirements / description text.

    Returns:
        A role-grouped dict: {type, summary, roles: [{role, description, candidates}]}.
    """
    global _last_session_id

    tm_config = load_app_config().get("talent_market", {})
    tm_mode = tm_config.get("mode", "local")

    logger.debug("[recruitment] search_candidates called, mode={}, talent_market.connected={}", tm_mode, talent_market.connected)
    from_market = False
    market_warning = ""

    if tm_mode == "remote" and talent_market.connected:
        try:
            logger.debug("[recruitment] Calling Talent Market API for JD: {}", job_description[:80])
            grouped = await talent_market.search(job_description)

            # Check for error response (e.g. insufficient credits)
            err_msg = _is_error_response(grouped)
            if err_msg:
                logger.warning("[recruitment] Talent Market returned error: {}", err_msg)
                # Fallback: retry without AI search if it was enabled
                use_ai = tm_config.get("use_ai_search", False)
                if use_ai:
                    logger.info("[recruitment] Retrying without AI search...")
                    grouped = await talent_market.search(job_description, use_ai=False)
                    err_msg2 = _is_error_response(grouped)
                    if err_msg2:
                        logger.warning("[recruitment] Non-AI search also failed: {}, falling back to local", err_msg2)
                        market_warning = f"Cloud search failed ({err_msg}). Using local talent pool instead."
                        grouped = _local_fallback_search(job_description)
                    elif not grouped.get("roles"):
                        # Talent Market API may return "results" instead of "roles" (format change)
                        grouped = _normalize_api_response(grouped)
                        if not grouped.get("roles"):
                            logger.warning("[recruitment] Non-AI search returned no roles (keys={}), falling back to local", list(grouped.keys())[:10])
                            market_warning = f"AI search unavailable ({err_msg}). Standard search returned no results. Using local talent pool."
                            grouped = _local_fallback_search(job_description)
                        else:
                            market_warning = f"AI search unavailable ({err_msg}). Showing standard search results."
                            from_market = True
                    else:
                        market_warning = f"AI search unavailable ({err_msg}). Showing standard search results."
                        from_market = True
                else:
                    market_warning = f"Cloud search failed ({err_msg}). Using local talent pool instead."
                    grouped = _local_fallback_search(job_description)
            else:
                grouped = _normalize_api_response(grouped)
                total = sum(len(r.get("candidates", [])) for r in grouped.get("roles", []))
                logger.info("Talent Market returned {} candidates in {} roles for JD: {}",
                            total, len(grouped.get("roles", [])), job_description[:80])
                for role_group in grouped.get("roles", []):
                    for idx, candidate in enumerate(role_group.get("candidates", [])):
                        talent_data = candidate.get("talent", {}) if isinstance(candidate.get("talent"), dict) else {}
                        profile = talent_data.get("profile", {}) if isinstance(talent_data, dict) else {}
                        talent_id = profile.get("id", "") or candidate.get("id", "") or candidate.get("talent_id", "")
                        talent_name = profile.get("name", "") or candidate.get("name", "")
                        talent_role = role_group.get("role", "")
                        logger.debug("[recruitment] Talent Market candidate #{}: id={}, name={}, role={}",
                                     idx + 1, talent_id, talent_name, talent_role)
                from_market = True
        except Exception as e:
            logger.opt(exception=e).error("Talent Market search failed, falling back to local: {!r}", e)
            market_warning = f"Cloud connection error. Using local talent pool instead."
            grouped = _local_fallback_search(job_description)
    else:
        if tm_mode == "remote" and not talent_market.connected:
            logger.info("[recruitment] Talent Market not connected, falling back to local")
            market_warning = "Cloud Talent Market not connected. Using local talent pool."
        else:
            logger.info("[recruitment] Using local talent pool (mode=local)")
        grouped = _local_fallback_search(job_description)

    _last_session_id = grouped.get("session_id", "")

    # Normalize Talent Market candidates into flat CandidateProfile dicts
    # and stash ALL candidates from ALL roles for shortlist lookup by ID
    _last_search_results.clear()
    for role_group in grouped.get("roles", []):
        normalized = []
        for c in role_group.get("candidates", []):
            # Check if this is a nested Talent Market response
            if "talent" in c and isinstance(c.get("talent"), dict):
                c = _normalize_market_candidate(c)
            cid = _extract_candidate_id(c)
            if cid:
                _last_search_results[cid] = c
            else:
                logger.warning("[recruitment] Candidate has no extractable ID, keys={}, skipping from shortlist cache", list(c.keys())[:10])
            normalized.append(c)
        role_group["candidates"] = normalized
    logger.debug("[recruitment] Normalized {} candidates into _last_search_results (from {} roles)",
                 len(_last_search_results), len(grouped.get("roles", [])))
    _persist_candidates()  # persist search cache to survive restarts

    # Talent Market results are pre-screened — auto-submit all as shortlist,
    # grouped by role, skipping HR's LLM filtering step.
    if from_market and _last_search_results:
        all_ids = list(_last_search_results.keys())
        logger.info("[recruitment] Auto-submitting {} Talent Market candidates as shortlist", len(all_ids))
        result = await _auto_submit_shortlist(job_description, all_ids, grouped.get("roles", []))
        resp = {
            "type": grouped.get("type", "market"),
            "summary": result,
            "roles": grouped.get("roles", []),
            "auto_shortlisted": True,
        }
        if market_warning:
            resp["warning"] = market_warning
        return resp

    if market_warning:
        grouped["warning"] = market_warning
    return grouped


@tool
def list_open_positions() -> list[dict]:
    """Return a list of open positions the company might want to fill.

    Returns:
        A list of dicts, each with role and priority fields.
    """
    positions = [
        {"role": "Engineer", "priority": "high", "reason": "Need more development capacity"},
        {"role": "Designer", "priority": "medium", "reason": "UI/UX improvements needed"},
        {"role": "Analyst", "priority": "medium", "reason": "Data-driven decisions"},
        {"role": "DevOps", "priority": "low", "reason": "Infrastructure automation"},
        {"role": "QA", "priority": "high", "reason": "Quality assurance gaps"},
        {"role": "Marketing", "priority": "low", "reason": "Growth and outreach"},
    ]
    return random.sample(positions, k=random.randint(2, 4))


async def _create_and_publish_batch(jd: str, candidates: list[dict], roles: list[dict]) -> str:
    """Create a pending batch and publish candidates_ready event.

    Shared by both auto-submit (Talent Market) and manual submit (local) paths.
    Returns confirmation message or error string.
    """
    import uuid as _uuid
    from onemancompany.core.events import CompanyEvent, event_bus

    if pending_candidates:
        existing_ids = list(pending_candidates.keys())
        return f"A shortlist is already pending (batch_id={existing_ids[0]})."

    if not candidates:
        return "ERROR: No valid candidates found."

    batch_id = str(_uuid.uuid4())[:8]
    pending_candidates[batch_id] = candidates
    _pending_project_ctx[batch_id] = {"session_id": _last_session_id}
    _persist_candidates()

    await event_bus.publish(CompanyEvent(
        type=EventType.CANDIDATES_READY,
        payload={
            "batch_id": batch_id,
            "jd": jd,
            "roles": roles,
            "candidates": candidates,
        },
        agent="HR",
    ))
    logger.info("Shortlist submitted: batch={}, {} candidates in {} roles",
                batch_id, len(candidates), len(roles))
    return f"Shortlist submitted (batch_id={batch_id}). {len(candidates)} candidates sent to CEO."


async def _auto_submit_shortlist(jd: str, candidate_ids: list[str], roles: list[dict]) -> str:
    """Auto-submit all Talent Market candidates as shortlist (no cap)."""
    all_candidates = [_last_search_results[cid] for cid in candidate_ids if cid in _last_search_results]
    return await _create_and_publish_batch(jd, all_candidates, roles)


@tool
async def submit_shortlist(jd: str, candidate_ids: list[str], roles: list[dict] | None = None) -> str:
    """Submit a shortlist of candidates to CEO for selection and interview.

    After calling search_candidates(), pick the top 12 candidates and submit
    their IDs here.  This sends the shortlist to the CEO's frontend for
    visual selection — do NOT hire directly.

    Args:
        jd: The job description used for the search.
        candidate_ids: List of candidate IDs (from search results) to include
            in the shortlist.  Maximum 12.
        roles: Optional role-grouped structure from search_candidates(). Each
            entry has {role, description, candidates}. If provided, candidates
            are re-hydrated with full data from _last_search_results.

    Returns:
        Confirmation message with batch_id.
    """
    logger.debug("[shortlist] submit_shortlist called: {} candidate_ids, pending_candidates keys={}",
                 len(candidate_ids), list(pending_candidates.keys()))

    # Build flat candidate list from IDs
    all_candidates = []
    for cid in candidate_ids[:12]:
        full = _last_search_results.get(cid)
        if full:
            all_candidates.append(full)
        else:
            logger.warning("submit_shortlist: candidate {} not found in search results", cid)

    if not all_candidates:
        return "ERROR: No valid candidates found. Call search_candidates() first."

    # Build hydrated role groups
    if roles:
        hydrated_roles = []
        for role_group in roles:
            hydrated_candidates = []
            for c in role_group.get("candidates", []):
                cid = c.get("id") or c.get("talent_id", "")
                full = _last_search_results.get(cid)
                if full:
                    hydrated_candidates.append(full)
            hydrated_roles.append({
                "role": role_group.get("role", ""),
                "description": role_group.get("description", ""),
                "candidates": hydrated_candidates,
            })
    else:
        hydrated_roles = [{"role": "Candidates", "description": jd, "candidates": all_candidates}]

    return await _create_and_publish_batch(jd, all_candidates, hydrated_roles)


# ---------------------------------------------------------------------------
# Restore candidates from disk on module load
# ---------------------------------------------------------------------------

_load_candidates_from_disk()
