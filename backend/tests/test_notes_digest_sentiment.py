"""NOTE sentiment tag (news scorer, kept apart from the user's own sentiment) and AI digest.

The scorer and the LLM are stubbed: no model download and no network call happens here.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from showme.engine.agents import llm_router
from showme.engine.functions.misc import notes as notes_mod
from showme.engine.functions.misc.notes import NOTEFunction
from showme.engine.services import sentiment as sentiment_service


@pytest.fixture
def home(tmp_path, monkeypatch) -> Path:
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    notes_mod._SENTIMENT_CACHE.clear()
    return tmp_path


@pytest.fixture(autouse=True)
def stub_scorer(monkeypatch):
    def fake(text: str) -> dict:
        low = text.lower()
        if "beat" in low:
            return {"label": "positive", "score": 0.5, "model": "stub-scorer"}
        if "miss" in low:
            return {"label": "negative", "score": -0.4, "model": "stub-scorer"}
        return {"label": "neutral", "score": 0.0, "model": "stub-scorer"}

    monkeypatch.setattr(sentiment_service, "score_text", fake)


async def _run(**params):
    return await NOTEFunction().execute(**params)


async def _save(title: str, body: str = "") -> str:
    out = (await _run(action="save", title=title, body=body)).data
    assert out["status"] == "saved"
    return out["note"]["id"]


@pytest.mark.asyncio
async def test_list_rows_carry_an_auto_sentiment_tag_naming_the_scorer(home: Path) -> None:
    await _save("Q3 beat", "Revenue beat consensus")
    rows = (await _run(action="list")).data["rows"]
    assert rows[0]["sentiment_tag"] == {"label": "positive", "score": 0.5, "model": "stub-scorer"}


@pytest.mark.asyncio
async def test_auto_tag_is_kept_apart_from_the_users_own_sentiment(home: Path) -> None:
    out = (await _run(action="save", title="Guidance miss", body="margin miss", sentiment="bullish")).data
    note = out["note"]
    assert note["sentiment"] == "bullish"
    assert note["sentiment_tag"]["label"] == "negative"
    stored = (await _run(action="get", id=note["id"])).data["note"]
    assert stored["sentiment"] == "bullish"


@pytest.mark.asyncio
async def test_a_failing_scorer_gives_no_tag_rather_than_a_zero(home: Path, monkeypatch) -> None:
    def broken(_text: str) -> dict:
        raise RuntimeError("model gone")

    monkeypatch.setattr(sentiment_service, "score_text", broken)
    await _save("Plain note", "text")
    rows = (await _run(action="list")).data["rows"]
    assert rows[0]["sentiment_tag"] is None


@pytest.mark.asyncio
async def test_tag_is_cached_per_note_version(home: Path, monkeypatch) -> None:
    calls = {"n": 0}

    def counting(_text: str) -> dict:
        calls["n"] += 1
        return {"label": "neutral", "score": 0.0, "model": "stub-scorer"}

    monkeypatch.setattr(sentiment_service, "score_text", counting)
    await _save("Cache me", "body")
    await _run(action="list")
    await _run(action="list")
    assert calls["n"] == 1


@pytest.mark.asyncio
async def test_digest_needs_note_ids(home: Path) -> None:
    out = (await _run(action="digest")).data
    assert out["status"] == "input_error"


@pytest.mark.asyncio
async def test_digest_refuses_more_than_the_limit(home: Path) -> None:
    ids = ",".join(f"x{i}" for i in range(notes_mod.DIGEST_MAX_NOTES + 1))
    out = (await _run(action="digest", ids=ids)).data
    assert out["status"] == "input_error"
    assert str(notes_mod.DIGEST_MAX_NOTES) in out["reason"]


@pytest.mark.asyncio
async def test_digest_without_a_key_is_an_honest_not_configured_state(home: Path) -> None:
    note_id = await _save("Chips", "Export controls tighten")
    out = (await _run(action="digest", ids=note_id)).data
    assert out["status"] == "not_configured"
    assert "Preferences" in out["reason"]
    assert "digest" not in out
    assert out["notes"] == [{"id": note_id, "title": "Chips"}]


@pytest.mark.asyncio
async def test_digest_with_a_model_answer_cites_notes_and_names_the_model(
    home: Path, monkeypatch
) -> None:
    a = await _save("Chips", "Export controls tighten")
    b = await _save("Banks", "Deposit flows")

    async def fake_complete(self, req):
        assert "[1]" in req.user and "[2]" in req.user
        return llm_router.LLMResult(text="Themes: export controls [1].", model="claude-haiku")

    monkeypatch.setattr(llm_router.LLMRouter, "complete", fake_complete)
    out = (await _run(action="digest", ids=f"{a},{b},missing-id")).data
    assert out["status"] == "ok"
    assert out["digest"].startswith("Themes:")
    assert out["model"] == "claude-haiku"
    assert [n["id"] for n in out["notes"]] == [a, b]
    assert out["missing_ids"] == ["missing-id"]
    assert "Model-generated" in out["label"]


@pytest.mark.asyncio
async def test_digest_model_error_is_reported_not_hidden(home: Path, monkeypatch) -> None:
    note_id = await _save("Solo", "text")

    async def failing(self, req):
        return llm_router.LLMResult(text="", model="claude-haiku", error="rate limited")

    monkeypatch.setattr(llm_router.LLMRouter, "complete", failing)
    out = (await _run(action="digest", ids=[note_id])).data
    assert out["status"] == "llm_error"
    assert out["reason"] == "rate limited"


@pytest.mark.asyncio
async def test_digest_with_unknown_ids_names_the_problem(home: Path) -> None:
    out = (await _run(action="digest", ids="abc")).data
    # No store yet: the ids do not resolve, so the digest names that instead of an LLM call.
    assert out["status"] == "input_error"


@pytest.mark.asyncio
async def test_a_scorer_that_recovers_fills_the_tag_on_the_next_list(home: Path, monkeypatch) -> None:
    healthy = sentiment_service.score_text
    state = {"up": False}

    def flaky(text: str) -> dict:
        if not state["up"]:
            raise RuntimeError("model still loading")
        return healthy(text)

    monkeypatch.setattr(sentiment_service, "score_text", flaky)
    await _save("Q3 beat", "Revenue beat consensus")
    assert (await _run(action="list")).data["rows"][0]["sentiment_tag"] is None
    state["up"] = True
    assert (await _run(action="list")).data["rows"][0]["sentiment_tag"]["label"] == "positive"
