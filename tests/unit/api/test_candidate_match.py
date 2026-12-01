"""候选人 id 匹配：id 与 talent_id 不一致时必须两边都认。

事故背景：CEO 在界面上看到候选人、点了招聘，后端报 Candidate not found，
前端只弹一句「用不了」，日志里什么都没有。原因是三条招聘路径都在用

    next((c for c in pool if (c.get("id") or c.get("talent_id")) == cid), None)

只认 ``id``，而前端卡片发的是 ``c.talent_id || c.id``。本地 talent 池里
两者恰好相同，所以平时看不出来；一旦 Talent Market 的 uuid 与 slug 不同、
或 LLM 提交 shortlist 时用 talent_id 覆盖了原值，就必然匹配失败。
"""

from __future__ import annotations

from onemancompany.api.routes import _find_candidate


def _c(cid: str, talent_id: str = "", name: str = "") -> dict:
    d = {"id": cid, "name": name or cid}
    if talent_id:
        d["talent_id"] = talent_id
    return d


class TestFindCandidate:
    def test_match_by_id(self):
        pool = [_c("uuid-1", "godogen"), _c("uuid-2", "qa-verifier")]
        assert _find_candidate(pool, "uuid-1")["talent_id"] == "godogen"

    def test_match_by_talent_id(self):
        """核心修复点：前端发 talent_id 时也要能找到。"""
        pool = [_c("uuid-1", "godogen")]
        found = _find_candidate(pool, "godogen")
        assert found is not None
        assert found["id"] == "uuid-1"

    def test_local_pool_where_both_equal(self):
        pool = [_c("godogen", "godogen")]
        assert _find_candidate(pool, "godogen")["id"] == "godogen"

    def test_candidate_without_talent_id(self):
        pool = [_c("only-id")]
        assert _find_candidate(pool, "only-id") is not None

    def test_candidate_without_id(self):
        """LLM 合并时可能只留下 talent_id。"""
        pool = [{"talent_id": "nano-banana", "name": "Nano"}]
        assert _find_candidate(pool, "nano-banana") is not None

    def test_missing_returns_none(self):
        assert _find_candidate([_c("a")], "b") is None

    def test_empty_pool(self):
        assert _find_candidate([], "a") is None

    def test_empty_cid_never_matches(self):
        """空 id 不能匹配到「既没 id 也没 talent_id」的候选，否则会招错人。"""
        assert _find_candidate([{"name": "no ids"}], "") is None
        assert _find_candidate([{"name": "no ids"}], None) is None

    def test_first_match_wins(self):
        pool = [_c("uuid-1", "dup"), _c("uuid-2", "dup")]
        assert _find_candidate(pool, "dup")["id"] == "uuid-1"

    def test_does_not_confuse_substring(self):
        assert _find_candidate([_c("godogen")], "godo") is None
