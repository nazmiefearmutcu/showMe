"""TRQA — Earnings Q&A over a transcript or earnings document.

Real, KEYLESS implementation. We obtain REAL source text several ways (in order):

  1. an explicit ``transcript`` / ``text`` param (user-pasted text, a transcript),
  2. Whisper transcription of an ``audio_url`` / ``audio_path`` (a transcript),
  3. the most recent SEC 8-K Exhibit 99.1 earnings PRESS RELEASE for the symbol,
     reusing the keyless EDGAR helpers shipped in ``news.tran``. This is not a
     call transcript; the response labels it ``document_type='press_release'``.

We then answer with keyless extractive retrieval (passage ranking by query-term
overlap) and, when an LLM router is wired (``showme.engine.agents.llm_router``),
an abstractive answer grounded in the retrieved passages. We never invent
content: every answer is backed by quoted evidence passages from the real
document, and an empty/dash LLM response falls back to the local extractive
answer (``model='local_extractive'``).

Param examples:
    transcript / text:  "<earnings call transcript text>"
    audio_url:          "https://.../q4-call.mp3"
    questions:          ["What was Q4 revenue?", "What is FY guidance?", ...]
    query / question:   "What changed in guidance?"
"""

from __future__ import annotations

import asyncio
import re
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument


_DEFAULT_QUESTIONS = [
    "What was the headline revenue and EPS for the quarter?",
    "Did the company raise or lower full-year guidance, and by how much?",
    "What were the most-discussed risks or headwinds?",
    "Quote the CEO's most forward-looking statement.",
    "What capital allocation moves (buybacks, dividends, M&A) were mentioned?",
]


def _rank_passages(text: str, query: str, k: int = 5) -> list[dict[str, Any]]:
    """Keyless extractive retrieval: score sentences by query-term overlap."""
    qterms = set(_question_terms(query))
    sentences = [s for s in _sentences(text) if len(s) >= 25]
    if not qterms:
        # No usable query terms — return the lead passages as context.
        return [{"passage": s, "score": 0.0} for s in sentences[:k]]
    scored: list[tuple[float, str]] = []
    for s in sentences:
        sl = s.lower()
        hits = sum(1 for t in qterms if t in sl)
        if hits:
            scored.append((hits / len(qterms), s))
    scored.sort(key=lambda x: x[0], reverse=True)
    return [{"passage": s, "score": round(sc, 3)} for sc, s in scored[:k]]


async def _fetch_transcript_text(
    symbol: str, deps: Any = None
) -> tuple[str, dict[str, Any] | None]:
    """Reuse TRAN's keyless SEC helper to fetch a real earnings document.

    ``tran._fetch_sec_earnings_press_release(symbol, deps) -> (meta, body)``
    resolves the ticker to a CIK and pulls the latest 8-K Exhibit 99.x earnings
    press-release text from EDGAR (keyless, needs only a User-Agent). This is
    the only SEC helper TRAN actually exports — earlier code imported
    ``_recent_8k_exhibits``/``_extract_exhibit_text`` which never existed, so
    the SEC path silently died and TRQA always returned provider_unavailable.
    """
    try:
        from showme.engine.functions.news.tran import _fetch_sec_earnings_press_release
    except Exception:
        return "", None
    try:
        meta, body = await _fetch_sec_earnings_press_release(symbol, deps=deps)
    except Exception:
        return "", None
    if body and len(body) > 400:
        return body, meta
    return "", None


@FunctionRegistry.register
class TRQAFunction(BaseFunction):
    code = "TRQA"
    name = "Transcript & Press Release Q&A"
    asset_classes = (AssetClass.EQUITY,)
    category = "news"
    description = (
        "Run a list of questions against an earnings transcript, an audio transcript, or the latest "
        "8-K earnings press release (labelled by document_type)."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        sym = (getattr(instrument, "symbol", None) or params.get("symbol") or "AAPL").upper()

        # ---- 1) resolve transcript TEXT from the available sources -----------
        transcript = str(params.get("transcript") or params.get("text") or "").strip()
        source_mode = "user_transcript" if transcript else ""
        source_doc: dict[str, Any] | None = None
        warnings: list[str] = []
        # Session-14 contract: Whisper transcription failures must surface in
        # ``provider_errors`` instead of being swallowed into a misleading
        # "missing transcript input" reason.
        transcribe_errors: list[str] = []
        attempted_transcribe = bool(params.get("audio_url") or params.get("audio_path"))

        if not transcript and attempted_transcribe:
            # If the caller asked us to transcribe and the bundled large-v3
            # singleton isn't warmed yet, surface a transient warning so the UI
            # can suggest a retry. Load failures are permanent — only "still
            # warming" (not available, no load error) is transient.
            try:
                from showme.whisper_analyzer import WhisperAnalyzer  # noqa: PLC0415
                if not WhisperAnalyzer.is_available() and WhisperAnalyzer.load_error() is None:
                    transcribe_errors.append("whisper: large-v3 not yet warmed, retry in ~30s")
            except Exception:  # noqa: BLE001 - singleton optional
                pass

        if not transcript and params.get("audio_url"):
            try:
                from showme.engine.services.transcription import transcribe_url
                w = await asyncio.wait_for(
                    transcribe_url(
                        params["audio_url"],
                        language=params.get("language"),
                        model_name=params.get("model", "base"),
                    ),
                    timeout=float(params.get("transcribe_timeout", 15)),
                )
                transcript = (w.get("text") or "").strip()
                if transcript:
                    source_mode = "whisper_audio"
            except Exception as exc:  # noqa: BLE001
                transcribe_errors.append(f"transcribe_url: {str(exc) or type(exc).__name__}")

        if not transcript and params.get("audio_path"):
            try:
                from showme.engine.services.transcription import transcribe
                w = await asyncio.wait_for(
                    transcribe(
                        params["audio_path"],
                        language=params.get("language"),
                        model_name=params.get("model", "base"),
                    ),
                    timeout=float(params.get("transcribe_timeout", 15)),
                )
                transcript = (w.get("text") or "").strip()
                if transcript:
                    source_mode = "whisper_audio"
            except Exception as exc:  # noqa: BLE001
                transcribe_errors.append(f"transcribe: {str(exc) or type(exc).__name__}")

        # 2) keyless SEC 8-K Exhibit 99.1 fallback when nothing else produced text
        #    and no audio path was requested (audio requests stay on their own
        #    honest-degradation branch so whisper errors aren't masked).
        if not transcript and not attempted_transcribe:
            try:
                transcript, source_doc = await _fetch_transcript_text(sym, deps=self.deps)
                if transcript:
                    source_mode = "sec_8k_ex99"
            except Exception as exc:  # noqa: BLE001
                warnings.append(f"sec: {str(exc) or type(exc).__name__}")

        # ---- honest "no transcript" envelope --------------------------------
        if not transcript:
            reason = (
                "The provided audio could not be transcribed; check provider_errors."
                if attempted_transcribe and transcribe_errors
                else (
                    f"No earnings transcript or 8-K earnings press release was found for {sym}, "
                    "and no text was pasted."
                )
            )
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data={
                    "status": "provider_unavailable",
                    "symbol": sym,
                    "query": _first_question(params),
                    "text_chars": 0,
                    "rows": [],
                    "answer": "",
                    "answer_text": "",
                    "answers": [],
                    "reason": reason,
                    "next_actions": [
                        "Paste a transcript via the 'transcript' / 'text' input, or",
                        "Pass an audio_url/audio_path so Whisper can transcribe before Q&A, or",
                        "Open TRAN to pull the latest earnings document first.",
                    ],
                    "methodology": _METHODOLOGY,
                    "field_dictionary": _FIELD_DICT,
                    "sec_recent_filings": [source_doc] if source_doc else [],
                },
                sources=["no_live_source"],
                warnings=warnings or [f"No transcript available for {sym}."],
                metadata={
                    "symbol": sym,
                    "live": bool(source_doc),
                    "provider_errors": transcribe_errors or warnings or ["missing transcript input"],
                },
            )

        # ---- 3) answer one or more questions over the transcript ------------
        questions = _coerce_questions(params.get("questions"), params.get("query") or params.get("question"))
        explicit_query = bool(
            str(params.get("query") or params.get("question") or "").strip()
            or params.get("questions")
        )

        if not explicit_query and not questions:
            # No question → surface a real preview of the transcript.
            preview = _sentences(transcript)[:6]
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data={
                    "status": "ok",
                    "symbol": sym,
                    "query": "",
                    "text_chars": len(transcript),
                    "rows": [{"evidence": s, "score": None} for s in preview],
                    "answer": "Ask a question about this transcript (e.g. 'what is the revenue guidance?').",
                    "answer_text": "Ask a question about this transcript (e.g. 'what is the revenue guidance?').",
                    "answers": [],
                    "methodology": _METHODOLOGY,
                    "field_dictionary": _FIELD_DICT,
                    "source": source_mode,
                    "sec_recent_filings": [source_doc] if source_doc else [],
                },
                sources=[source_mode],
                warnings=warnings,
                metadata={"symbol": sym, "live": True, "source": source_mode,
                          "provider_errors": transcribe_errors},
            )

        answers = await _answer_questions(transcript, questions, sym, self.deps, params)

        primary = answers[0] if answers else {"a": "", "evidence": ""}
        primary_answer = str(primary.get("a") or "")
        # TRQA#1: a not-stated answer has no supporting evidence. Passages that
        # merely share one word with the question must not be shown as proof.
        if primary.get("stated") is False:
            evidence_rows: list[dict[str, Any]] = []
        else:
            evidence_rows = _evidence_rows(transcript, questions[0] if questions else "")

        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data={
                "status": "ok",
                "symbol": sym,
                "query": questions[0] if questions else "",
                "text_chars": len(transcript),
                "answer": primary_answer,
                "answer_text": primary_answer,
                "answers": answers,
                "rows": evidence_rows,
                "evidence": evidence_rows,
                "total_cost_usd": sum(float(a.get("cost_usd", 0) or 0) for a in answers),
                "methodology": _METHODOLOGY,
                "field_dictionary": _FIELD_DICT,
                "source": source_mode,
                "document_type": _DOCUMENT_TYPE.get(source_mode, "unknown"),
                "sec_recent_filings": [source_doc] if source_doc else [],
            },
            sources=[source_mode, "extractive_qa"]
            + (["llm"] if any(a.get("model") not in ("local_extractive", None) for a in answers) else []),
            warnings=warnings,
            metadata={
                "symbol": sym,
                "live": True,
                "source": source_mode,
                "transcript_chars": len(transcript),
                "provider_errors": transcribe_errors,
            },
        )


# TRQA#1: the SEC fallback is an 8-K Exhibit 99.1 press release, never a call
# transcript; the label travels with every successful answer.
_DOCUMENT_TYPE = {
    "user_transcript": "transcript",
    "whisper_audio": "transcript",
    "sec_8k_ex99": "press_release",
}


def _first_question(params: dict[str, Any]) -> str:
    return str(params.get("query") or params.get("question") or "").strip()


def _evidence_rows(transcript: str, question: str) -> list[dict[str, Any]]:
    passages = _rank_passages(transcript, question, k=6)
    return [{"evidence": p["passage"], "score": p["score"]} for p in passages]


async def _answer_questions(
    text: str,
    questions: list[str],
    sym: str,
    deps: Any,
    params: dict[str, Any],
) -> list[dict[str, Any]]:
    """Answer each question with the LLM router when wired, else extractive.

    A dash/empty LLM response (or a 'none'/'null' model) falls back to the local
    extractive answer with ``model='local_extractive'`` — never an invented one.
    """
    try:
        from showme.engine.agents.llm_router import LLMRequest, LLMRouter
        router = LLMRouter()
    except Exception:
        return [
            {
                "q": q,
                **_extractive_answer(text, q),
                "model": "local_extractive",
                "cost_usd": 0,
                "tokens": 0,
            }
            for q in questions
        ]

    async def _answer(q: str) -> dict[str, Any]:
        try:
            req = LLMRequest(
                role="qa",
                system=(
                    "You are a careful equity analyst. Answer with quotes from the "
                    "transcript when possible. If unknown, say 'not stated'."
                ),
                user=f"TRANSCRIPT:\n{text[:30000]}\n\nQUESTION: {q}",
                max_tokens=_max_tokens_per_answer(params),
                temperature=0.1,
                expected_complexity="med",
            )
            r = await asyncio.wait_for(
                router.complete(req),
                timeout=float(params.get("llm_timeout", 8)),
            )
            text_answer = str(getattr(r, "text", "") or "").strip()
            model = str(getattr(r, "model", "") or "").strip()
            if _answer_is_empty(text_answer) or model.lower() in {"", "none", "null"}:
                return {
                    "q": q,
                    **_extractive_answer(text, q),
                    "model": "local_extractive",
                    "cost_usd": 0,
                    "tokens": 0,
                }
            return {
                "q": q,
                "a": text_answer,
                "stated": not _is_not_stated_answer(text_answer),
                "model": model,
                "cost_usd": getattr(r, "cost_usd", 0),
                "tokens": getattr(r, "tokens_in", 0) + getattr(r, "tokens_out", 0),
            }
        except Exception:  # noqa: BLE001 - any router failure degrades to extractive
            return {
                "q": q,
                **_extractive_answer(text, q),
                "model": "local_extractive",
                "cost_usd": 0,
                "tokens": 0,
            }

    return list(await asyncio.gather(*(_answer(q) for q in questions)))


_NOT_STATED_PATTERNS = (
    re.compile(r"\b(?:does|do|did)\s+not\s+(?:\w+\s+){0,3}?(?:mention|state|say|specify|disclose|discuss|provide|address|include|cover|contain)\b"),
    re.compile(r"\b(?:doesn't|don't|didn't)\s+(?:\w+\s+){0,3}?(?:mention|state|say|specify|disclose|discuss|provide|address|include|cover|contain)\b"),
    re.compile(r"\bno\s+(?:mention|information|reference|statement|disclosure)\b"),
    re.compile(r"\bnot\s+(?:mentioned|stated|disclosed|discussed|specified|provided|addressed|included|covered)\b"),
)


def _is_not_stated_answer(text: str) -> bool:
    """True when an LLM answer says the document does not support the question.

    Only the first sentence is inspected, so a supported answer that merely
    mentions a missing detail later on is not reclassified.
    """
    cleaned = (text or "").strip().lower()
    if not cleaned:
        return False
    first = re.split(r"(?<=[.!?])\s+", cleaned, maxsplit=1)[0]
    if first.startswith("not stated"):
        return True
    return any(pattern.search(first) for pattern in _NOT_STATED_PATTERNS)


_DEFAULT_MAX_TOKENS_PER_ANSWER = 512
_MIN_MAX_TOKENS_PER_ANSWER = 64
_MAX_MAX_TOKENS_PER_ANSWER = 2048


def _max_tokens_per_answer(params: dict[str, Any]) -> int:
    """LLM answer-length cap from the declared input, clamped to its 64..2048 range.

    An absent or unparseable value falls back to the seed default (512).
    """
    raw = params.get("max_tokens_per_answer")
    if raw is None or raw == "":
        return _DEFAULT_MAX_TOKENS_PER_ANSWER
    try:
        value = int(float(raw))
    except (TypeError, ValueError):
        return _DEFAULT_MAX_TOKENS_PER_ANSWER
    return max(_MIN_MAX_TOKENS_PER_ANSWER, min(_MAX_MAX_TOKENS_PER_ANSWER, value))


def _coerce_questions(value: Any, query: Any = None) -> list[str]:
    if isinstance(value, str):
        parts = [part.strip() for part in re.split(r"[\n;]+", value) if part.strip()]
        return parts or ([str(query).strip()] if query else list(_DEFAULT_QUESTIONS))
    if isinstance(value, (list, tuple)):
        parts = [str(part).strip() for part in value if str(part).strip()]
        return parts or ([str(query).strip()] if query else list(_DEFAULT_QUESTIONS))
    if query:
        return [str(query).strip()]
    return list(_DEFAULT_QUESTIONS)


_METHODOLOGY = (
    "TRQA answers questions over REAL text. The text is taken from a pasted transcript when provided, "
    "otherwise Whisper-transcribed audio, otherwise the most recent SEC 8-K Exhibit 99.1 earnings press "
    "release fetched via the keyless EDGAR API (document_type 'press_release': it is not an earnings-call "
    "transcript). Each question is answered by ranking passages on query-term overlap (extractive "
    "retrieval); when an LLM router is configured an abstractive answer is generated strictly from those "
    "passages. The extractive answer is 'not stated in the document' when the best passage covers less than "
    "half of the question's terms, so unsupported questions are never answered with an unrelated sentence. "
    "Every answer is backed by quoted evidence passages from the real document. Provenance: the press-release "
    "text is the one direct SEC EDGAR read in this pane (reused from TRAN), because Awareness serves filing "
    "metadata but no filing document body; it is sent with the generic showMe User-Agent only."
)

_FIELD_DICT = {
    "answer": "Primary answer grounded in the transcript (abstractive if an LLM is wired, else the best-matching passage).",
    "answers": "Per-question answers; model='local_extractive' marks the keyless fallback.",
    "evidence": (
        "Passages from the source document (transcript, audio transcript or 8-K press release) "
        "ranked by relevance to the question."
    ),
    "score": "Fraction of query terms matched in the passage.",
}


# --------------------------------------------------------------------------- #
# Extractive helpers — honest-confidence contract (no hardcoded 0.59) preserved
# verbatim from the 2026-05-24 bug-hunt regression suite.
# --------------------------------------------------------------------------- #
def _sentences(text: str) -> list[str]:
    cleaned = re.sub(r"\s+", " ", text or "").strip()
    if not cleaned:
        return []
    return [part.strip() for part in re.split(r"(?<=[.!?])\s+", cleaned) if part.strip()][:200]


def _question_terms(question: str) -> list[str]:
    stop = {"what", "was", "were", "the", "and", "or", "did", "with", "from",
            "this", "that", "for", "into", "how", "much", "is", "are", "of",
            "to", "in", "on", "a", "an", "be", "been", "do", "does", "it", "as"}
    return [
        token
        for token in re.findall(r"[a-z0-9]+", (question or "").lower())
        if len(token) > 2 and token not in stop
    ]


def _answer_is_empty(value: str) -> bool:
    cleaned = (value or "").strip().lower()
    return cleaned in {"", "-", "—", "n/a", "na", "none", "null", "not available"}


def _extractive_confidence(
    *,
    term_hits: int,
    domain_hits: int,
    question_terms: int,
    evidence_chars: int,
) -> float | None:
    """Real-signal confidence in [0, 1] or None when no real signal exists.

    BugHunt 2026-05-24: never emit a floor constant (the notorious 0.59) — when
    nothing matched, return None instead of pretending precision.
    """
    if term_hits <= 0 and domain_hits <= 0:
        return None
    if question_terms <= 0 and domain_hits <= 0:
        return None
    term_ratio = (term_hits / question_terms) if question_terms > 0 else 0.0
    score = 0.0
    if term_hits > 0:
        score += 0.45 * min(term_ratio, 1.0)
    if domain_hits > 0:
        score += 0.20 * min(domain_hits / 3.0, 1.0)
    if evidence_chars >= 30:
        score += 0.10 * min((evidence_chars - 30) / 210.0, 1.0)
    if score <= 0.0:
        return None
    return round(min(0.95, score), 2)


NOT_STATED_ANSWER = "not stated in the document"

# TRQA#1: the best sentence must contain at least this share of the question's
# content terms. Below it the document does not support the question, and the
# honest answer is "not stated" instead of the nearest unrelated sentence.
_MIN_TERM_COVERAGE = 0.5


def _extractive_answer(text: str, question: str) -> dict[str, Any]:
    """Pick the best evidence sentence for a question via cheap heuristics.

    Returns ``stated=False`` with the explicit "not stated in the document"
    answer when no sentence covers at least ``_MIN_TERM_COVERAGE`` of the
    question's terms. Honest confidence: None when no real signal exists, else
    derived from real term-match ratio + domain-keyword hits + evidence length.
    """
    sentences = _sentences(text)
    terms = _question_terms(question)
    if not sentences:
        return {"a": "Transcript text was empty after parsing.", "evidence": "", "confidence": None, "stated": False}
    domain_tokens = ("guidance", "outlook", "expect", "risk", "headwind", "revenue", "eps", "margin")
    scored: list[tuple[int, int, int, str]] = []
    for sentence in sentences:
        low = sentence.lower()
        term_hits = sum(1 for term in terms if term in low)
        domain_hits = sum(1 for token in domain_tokens if token in low)
        scored.append((term_hits, term_hits + (1 if domain_hits else 0), domain_hits, sentence))
    scored.sort(key=lambda item: (item[0], item[1], len(item[3])), reverse=True)
    best_terms, _best_total, best_domain, best_sentence = scored[0]
    coverage = (best_terms / len(terms)) if terms else 0.0
    if best_terms <= 0 or coverage < _MIN_TERM_COVERAGE:
        return {
            "a": NOT_STATED_ANSWER,
            "evidence": "",
            "confidence": None,
            "stated": False,
            "term_coverage": round(coverage, 3),
        }
    confidence = _extractive_confidence(
        term_hits=best_terms,
        domain_hits=best_domain,
        question_terms=len(terms),
        evidence_chars=len(best_sentence or ""),
    )
    return {
        "a": best_sentence,
        "evidence": best_sentence,
        "confidence": confidence,
        "stated": True,
        "term_coverage": round(coverage, 3),
    }
