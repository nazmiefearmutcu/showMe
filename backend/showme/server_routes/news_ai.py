"""Per-story news analysis and translation routes.

* ``POST /api/news/analyze``: structured analysis of one story through the LLM router. The lead
  article text is fetched from the publisher page when the story has a public http(s) link
  (``input_basis`` says ``full_article``); otherwise the headline and feed summary are used and
  ``fetch_note`` says why. The result is cached per story id and input text, so a changed headline
  or summary is a new analysis; ``cached`` says when it came from the cache.
* ``POST /api/news/translate``: translate the headline and summary to English through the
  configured provider, cached per story id and target language.

Both routes answer with a status instead of an error when the prerequisite is missing
(``llm_required``, ``provider_required``, ``already_en``), so the UI can say why.
"""

from __future__ import annotations

import asyncio
from typing import Any

from fastapi import APIRouter, FastAPI, HTTPException
from pydantic import BaseModel, ConfigDict, Field

from showme.engine.services import news_ai

from . import AppDeps


class AnalyzeBody(BaseModel):
    model_config = ConfigDict(extra="ignore")

    story_id: str = Field(..., min_length=1, max_length=200)
    title: str = Field(..., min_length=1, max_length=500)
    summary: str | None = Field(default=None, max_length=4000)
    language: str | None = Field(default=None, max_length=12)
    url: str | None = Field(default=None, max_length=2000)
    refresh: bool = False


class TranslateBody(BaseModel):
    model_config = ConfigDict(extra="ignore")

    story_id: str = Field(..., min_length=1, max_length=200)
    title: str = Field(..., min_length=1, max_length=500)
    summary: str | None = Field(default=None, max_length=4000)
    language: str | None = Field(default=None, max_length=12)
    target: str = Field(default="en", max_length=8)


def _llm_status(error: str | None) -> str:
    return "llm_required" if error and "no LLM provider" in error else "error"


async def _lead_text(url: str | None) -> tuple[str | None, str]:
    """The article text when it can be read, and the fetch note that says what the analysis used."""
    if not url:
        return None, news_ai.FETCH_NOTE_NO_LINK
    try:
        text = await news_ai.fetch_article_text(url)
    except Exception:  # noqa: BLE001 - any fetch failure falls back to the headline and summary
        text = None
    if text:
        return text, news_ai.FETCH_NOTE_FULL
    return None, news_ai.FETCH_NOTE_FAILED


def _basis_label(article_text: str | None) -> str:
    return news_ai.BASIS_FULL if article_text else news_ai.BASIS_HEADLINE


def _split_cached(payload: dict[str, Any]) -> tuple[dict[str, Any], str, str]:
    """Analysis, input basis and fetch note from a cache row (rows written before the basis existed
    hold the analysis alone and were built from the headline and summary)."""
    if "analysis" in payload and isinstance(payload.get("analysis"), dict):
        return (
            payload["analysis"],
            str(payload.get("input_basis") or news_ai.BASIS_HEADLINE),
            str(payload.get("fetch_note") or news_ai.FETCH_NOTE_HEADLINE),
        )
    return payload, news_ai.BASIS_HEADLINE, news_ai.FETCH_NOTE_HEADLINE


async def _analyze(body: AnalyzeBody) -> dict[str, Any]:
    lang = news_ai.analysis_cache_lang(body.language, body.title, body.summary)
    if not body.refresh:
        cached = await asyncio.to_thread(news_ai.cache_get, body.story_id, news_ai.ANALYSIS_KIND, lang)
        if cached is not None:
            analysis, basis, note = _split_cached(cached["payload"])
            return {
                "status": "ok",
                "analysis": analysis,
                "model": cached["model"],
                "model_generated": True,
                "generated_utc": cached["created_utc"],
                "input_basis": basis,
                "fetch_note": note,
                "cached": True,
            }

    from showme.engine.agents.llm_router import LLMRequest, LLMRouter

    article_text, fetch_note = await _lead_text(body.url)
    system, user = news_ai.analysis_prompt(body.title, body.summary, body.language, article_text)
    request = LLMRequest(role="summarize", system=system, user=user, max_tokens=700, temperature=0.2)
    try:
        result = await asyncio.wait_for(LLMRouter().complete(request), timeout=news_ai.LLM_ANALYSIS_TIMEOUT_S)
    except asyncio.TimeoutError:
        return {"status": "error", "reason": "The LLM did not answer in time.", "cached": False}
    except Exception as exc:  # noqa: BLE001 - a router failure is a status the panel can show, not a 500
        return {
            "status": "error",
            "reason": f"Analysis failed: the LLM call raised {type(exc).__name__}.",
            "cached": False,
        }
    if result.error:
        status = _llm_status(result.error)
        message = news_ai.NO_LLM_MESSAGE if status == "llm_required" else f"Analysis failed: {result.error}"
        return {"status": status, "reason": message, "cached": False}

    analysis = news_ai.parse_analysis(result.text)
    if analysis is None:
        return {
            "status": "error",
            "reason": "The model did not return the expected analysis. Try again.",
            "model": result.model,
            "cached": False,
        }
    basis = _basis_label(article_text)
    stored = {"analysis": analysis, "input_basis": basis, "fetch_note": fetch_note}
    created = await asyncio.to_thread(
        news_ai.cache_put, body.story_id, news_ai.ANALYSIS_KIND, lang, stored, result.model
    )
    return {
        "status": "ok",
        "analysis": analysis,
        "model": result.model,
        "model_generated": True,
        "generated_utc": created,
        "input_basis": basis,
        "fetch_note": fetch_note,
        "cached": False,
    }


async def _translate(body: TranslateBody) -> dict[str, Any]:
    if (body.language or "").lower() == "en":
        return {"status": "already_en", "detected_language": "en", "cached": False}
    target = body.target.lower()
    if target != "en":
        return {"status": "error", "reason": "Only English is supported as the target."}

    provider = news_ai.translation_provider()
    if provider is None:
        return {"status": "provider_required", "reason": news_ai.NO_TRANSLATE_MESSAGE, "cached": False}
    name, key = provider

    cached = await asyncio.to_thread(news_ai.cache_get, body.story_id, news_ai.TRANSLATION_KIND, target)
    if cached is not None:
        return {**cached["payload"], "cached": True, "translated_utc": cached["created_utc"]}

    texts = [body.title] + ([body.summary] if body.summary else [])
    try:
        detected, out = await news_ai.deepl_translate(texts, key, "EN")
    except RuntimeError as exc:
        return {"status": "error", "reason": str(exc), "provider": name, "cached": False}
    if detected == "en":
        return {"status": "already_en", "detected_language": "en", "provider": name, "cached": False}
    payload = {
        "status": "ok",
        "detected_language": detected,
        "provider": name,
        "translated": {"title": out[0], "summary": out[1] if len(out) > 1 else None},
    }
    created = await asyncio.to_thread(
        news_ai.cache_put, body.story_id, news_ai.TRANSLATION_KIND, target, payload, name
    )
    return {**payload, "cached": False, "translated_utc": created}


def register(app: FastAPI, deps: AppDeps) -> None:  # noqa: ARG001 - deps unused; kept for the route contract
    router = APIRouter()

    @router.post("/api/news/analyze")
    async def analyze_story(body: AnalyzeBody) -> dict[str, Any]:
        try:
            return await _analyze(body)
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=500, detail=str(exc)) from exc

    @router.post("/api/news/translate")
    async def translate_story(body: TranslateBody) -> dict[str, Any]:
        try:
            return await _translate(body)
        except Exception as exc:  # noqa: BLE001
            raise HTTPException(status_code=500, detail=str(exc)) from exc

    app.include_router(router)
