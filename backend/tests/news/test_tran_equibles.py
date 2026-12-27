"""TRAN with the optional Equibles source: missing key, rate limit and fallback.

The payloads keep the shape of real ``/v1`` responses with invented text. Equibles is
served by an httpx mock transport and the SEC fetch is patched, so no network is used.
"""

from __future__ import annotations

import asyncio

import httpx
import pytest

from showme import secret_store
from showme.engine.core.base_data_source import RateLimitError
from showme.engine.core.base_function import FunctionDeps
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.data_sources.equity import equibles_adapter as eq_mod
from showme.engine.data_sources.equity.equibles_adapter import EquiblesAdapter
from showme.engine.functions.news import tran as tran_mod
from showme.engine.functions.news.tran import TRANFunction

KEY = "eq_test_key_1234567890"


def _event(year: int, quarter: int, **over):
    return {
        "id": f"event-{year}-{quarter}", "title": f"Q{quarter} FY{year} Earnings Call",
        "callDate": "2026-07-30T00:00:00+00:00", "callDateIsPeriodEnd": False,
        "fiscalYear": year, "fiscalQuarter": quarter, "status": "Concluded",
        "hasTranscript": True, **over,
    }


def _turn(name, role, text, start):
    return {"speakerIndex": 0, "speakerName": name, "speakerRole": role,
            "text": text, "startSeconds": start, "endSeconds": start + 5}


TURNS = [
    _turn("Pat Doe", "CEO", "Welcome to the call.", 1.5),
    _turn(None, "Operator", "The first question, please.", 60.0),
    _turn("Sam Roe", "Analyst — Example Bank", "How was demand?", 65.25),
]


class _Api:
    """Equibles behind a mock transport. ``fail`` maps a path suffix to a response."""

    def __init__(self) -> None:
        self.events = [_event(2026, 3), _event(2026, 2)]
        self.turns = TURNS
        self.corrections: list[dict] = []
        self.filed_record = False
        self.sec: tuple[dict, str] | Exception = (
            {"form": "8-K", "quarter": None, "event_date": "2026-10-29", "source": "sec_edgar"}, "Release text.",
        )
        self.fail: dict[str, httpx.Response] = {}
        self.requests: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        path = request.url.path
        for suffix, response in self.fail.items():
            if path.endswith(suffix):
                return response
        if path.endswith("/investor-events"):
            return httpx.Response(200, json={"data": self.events})
        if path.endswith("/speakers"):
            offset, limit = (int(request.url.params[k]) for k in ("offset", "limit"))
            rows = self.turns[offset:offset + limit]
            return httpx.Response(200, json={
                "data": rows, "hasMore": offset + len(rows) < len(self.turns),
                "corrections": self.corrections, "isFiledRecord": self.filed_record,
            })
        return httpx.Response(200, json={"qaStartTurnIndex": 1, "data": []})


@pytest.fixture
def api(monkeypatch):
    monkeypatch.delenv("EQUIBLES_API_KEY", raising=False)

    fake = _Api()

    async def _fake_sec(symbol, deps=None, quarter=None):  # noqa: ARG001
        if isinstance(fake.sec, Exception):
            raise fake.sec
        meta, body = fake.sec
        return {**meta, "quarter": quarter}, body

    from showme.engine.services import transcripts_archive as archive

    monkeypatch.setattr(tran_mod, "_fetch_sec_earnings_press_release", _fake_sec)
    monkeypatch.setattr(archive, "list_for_symbol", lambda *a, **k: [])
    return fake


def _adapter(api: _Api, key: str | None = KEY) -> EquiblesAdapter:
    adapter = EquiblesAdapter()
    if key is not None:
        adapter.api_key = key
    adapter._client = httpx.AsyncClient(
        base_url=adapter.base_url, transport=httpx.MockTransport(api),
    )
    return adapter


async def _run(adapter: EquiblesAdapter | None, **params):
    fn = TRANFunction()
    fn.deps = FunctionDeps(equibles=adapter)
    return await fn.execute(Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY), **params)


def _assert_release(result) -> None:
    assert result.data["status"] == "ok"
    assert result.data["document_type"] == "earnings_press_release"
    assert result.data["data_mode"] == "live_official"
    assert result.sources == ["sec_edgar"]
    assert result.data["event"]["source"] == "sec_edgar"


# ── With a key ─────────────────────────────────────────────────────────────


async def test_newest_call_is_returned_as_speaker_turns(api) -> None:
    result = await _run(_adapter(api))
    data = result.data
    assert data["document_type"] == "transcript"
    assert data["data_mode"] == "delayed_reference"
    assert result.sources == ["equibles"]
    assert data["event"]["quarter"] == "Q3 FY26"
    assert data["event"]["event_date"] == "2026-07-30"
    assert [(r["section"], r["speaker"], r["role"], r["timestamp_seconds"]) for r in data["rows"]] == [
        ("prepared_remarks", "Pat Doe", "CEO", 1.5),
        ("qa", None, "Operator", 60.0),
        ("qa", "Sam Roe", "Analyst — Example Bank", 65.25),
    ]
    assert all(r.headers["Authorization"] == f"Bearer {KEY}" for r in api.requests)
    assert all(KEY not in str(r.url) for r in api.requests)


async def test_requested_quarter_selects_that_call(api) -> None:
    result = await _run(_adapter(api), quarter="Q2 2026")
    assert result.data["event"]["quarter"] == "Q2 FY26"
    assert any("/earnings-calls/2026/2/speakers" in str(r.url) for r in api.requests)


async def test_every_page_of_a_long_call_is_read(api) -> None:
    api.turns = [_turn("Pat Doe", "CEO", f"Line {i}.", float(i)) for i in range(450)]
    result = await _run(_adapter(api))
    assert [r["utterance"] for r in result.data["rows"]] == [f"Line {i}." for i in range(450)]


async def test_provider_corrections_reach_the_warnings(api) -> None:
    api.corrections = [{"note": "Capex: the transcript reads $630 million, the 8-K $553 million."}]
    result = await _run(_adapter(api))
    assert any("the 8-K $553 million" in w for w in result.warnings)


async def test_unknown_qa_start_does_not_guess_a_section(api) -> None:
    api.fail["/questions"] = httpx.Response(500)
    result = await _run(_adapter(api))
    assert {r["section"] for r in result.data["rows"]} == {"transcript"}
    assert any("Q&A is unknown" in w for w in result.warnings)


# ── Missing credentials ────────────────────────────────────────────────────


async def test_without_a_key_the_result_is_the_keyless_one(api) -> None:
    keyless = await _run(None)
    result = await _run(_adapter(api, key=None))
    _assert_release(result)
    assert api.requests == []
    assert result.warnings == keyless.warnings
    assert result.data["event"] == keyless.data["event"]


async def test_key_saved_in_preferences_is_used_without_a_restart(api) -> None:
    adapter = _adapter(api, key=None)
    _assert_release(await _run(adapter))
    secret_store.save_key("equibles", KEY)
    assert (await _run(adapter)).sources == ["equibles"]


# ── Rate limit ─────────────────────────────────────────────────────────────


async def test_rate_limit_falls_back_and_waits_for_the_reset(api, monkeypatch) -> None:
    clock = [1000.0]
    monkeypatch.setattr(eq_mod.time, "monotonic", lambda: clock[0])
    api.fail["/investor-events"] = httpx.Response(
        429, headers={"Retry-After": "3600"},
        json={"error": {"code": "rate_limited", "message": "Daily call limit exceeded"}},
    )
    adapter = _adapter(api)
    result = await _run(adapter)
    _assert_release(result)
    assert any("Daily call limit exceeded" in w for w in result.warnings)

    _assert_release(await _run(adapter))
    assert len(api.requests) == 1, "no request is sent before the limit resets"

    api.fail.clear()
    clock[0] += 3601
    assert (await _run(adapter)).sources == ["equibles"]


async def test_a_new_key_is_not_held_back_by_the_old_keys_limit(api) -> None:
    api.fail["/investor-events"] = httpx.Response(429, headers={"Retry-After": "3600"})
    adapter = _adapter(api)
    with pytest.raises(RateLimitError):
        await adapter.earnings_calls("AAPL")
    api.fail.clear()
    adapter.api_key = "eq_another_key_0987654321"
    assert await adapter.earnings_calls("AAPL")


# ── Fallback ───────────────────────────────────────────────────────────────


@pytest.mark.parametrize("response", [
    httpx.Response(401, json={"error": {"message": f"bad key {KEY}"}}),
    httpx.Response(404, json={"error": {"message": "Stock 'AAPL' not found."}}),
    httpx.Response(503),
    httpx.Response(200, text="not json"),
], ids=["invalid-key", "unknown-stock", "outage", "bad-body"])
async def test_a_failed_lookup_falls_back_to_the_release(api, response) -> None:
    api.fail["/investor-events"] = response
    result = await _run(_adapter(api))
    _assert_release(result)
    assert any(w.startswith("equibles: ") for w in result.warnings)
    assert KEY not in repr(result)


async def test_a_slow_answer_leaves_time_for_the_release(api, monkeypatch) -> None:
    monkeypatch.setattr(tran_mod, "_EQUIBLES_TIMEOUT_S", 0.01)
    adapter = _adapter(api)

    async def _slow(*a, **k):
        await asyncio.sleep(5)

    monkeypatch.setattr(adapter, "_get", _slow)
    result = await _run(adapter)
    _assert_release(result)
    assert "equibles: request timed out" in result.warnings


async def test_a_slow_qa_lookup_keeps_the_transcript(api, monkeypatch) -> None:
    monkeypatch.setattr(tran_mod, "_EQUIBLES_TIMEOUT_S", 0.6)
    adapter = _adapter(api)
    fast_get = adapter._get

    async def _get(endpoint, **params):
        if endpoint.endswith("/questions"):
            await asyncio.sleep(5)
        return await fast_get(endpoint, **params)

    monkeypatch.setattr(adapter, "_get", _get)
    result = await _run(adapter)
    assert result.sources == ["equibles"]
    assert [r["utterance"] for r in result.data["rows"]] == [t["text"] for t in TURNS]
    assert {r["section"] for r in result.data["rows"]} == {"transcript"}
    assert "equibles: the start of the Q&A is unknown for this call" in result.warnings


# ── Latest reported quarter ────────────────────────────────────────────────

NO_MATERIAL = [
    {"status": "Live"}, {"status": "Unavailable", "isTombstoned": True},
    {"status": "NoCallHeld"}, {"status": "Concluded"},
]


def _newer_call(**over) -> dict:
    return _event(2026, 4, callDate="2026-10-29T21:00:00+00:00", hasTranscript=False, **over)


@pytest.mark.parametrize("state", NO_MATERIAL, ids=lambda s: s["status"])
async def test_a_newer_quarter_without_a_transcript_shows_its_release(api, state) -> None:
    api.events = [_newer_call(**state), _event(2026, 3)]
    result = await _run(_adapter(api))
    _assert_release(result)
    assert result.data["notices"] == []
    assert api.requests[0].url.params["includeUncaptured"] == "true"


@pytest.mark.parametrize("sec", [
    tran_mod._SecLookupError("no 8-K"),
    # The newest filing is still the older quarter's own release.
    ({"form": "8-K", "event_date": "2026-07-30", "source": "sec_edgar"}, "Old release."),
], ids=["no-release", "only-the-older-release"])
async def test_the_older_call_is_shown_when_the_newer_quarter_has_no_release(api, sec) -> None:
    api.events = [_newer_call(status="Live"), _event(2026, 3), _event(2026, 2)]
    api.sec = sec
    result = await _run(_adapter(api))
    assert result.sources == ["equibles"]
    assert result.data["event"]["quarter"] == "Q3 FY26"
    assert result.data["document_type"] == "transcript"
    assert "form" not in result.data["event"]
    assert result.data["notices"] == [
        "The latest reported quarter has no call transcript. This is the Q3 FY26 call."
    ]


async def test_a_slow_release_lookup_leaves_time_for_the_older_call(api, monkeypatch) -> None:
    monkeypatch.setattr(tran_mod, "_TOTAL_BUDGET_S", 4.0)

    async def _slow_sec(*a, **k):
        await asyncio.sleep(30)

    monkeypatch.setattr(tran_mod, "_fetch_sec_earnings_press_release", _slow_sec)
    api.events = [_newer_call(status="Live"), _event(2026, 3)]
    result = await _run(_adapter(api))
    assert result.data["event"]["quarter"] == "Q3 FY26"
    assert "sec_edgar: SEC EDGAR request timed out" in result.warnings


@pytest.mark.parametrize("planned", [
    {"callDate": "2099-01-28T21:00:00+00:00"},
    {"callDate": "2026-09-30T00:00:00+00:00", "callDateIsPeriodEnd": True},
], ids=["future-date", "date-not-known"])
async def test_a_planned_call_does_not_hide_the_latest_transcript(api, planned) -> None:
    api.events = [_event(2026, 4, status="Scheduled", hasTranscript=False, **planned), _event(2026, 3)]
    result = await _run(_adapter(api))
    assert result.data["event"]["quarter"] == "Q3 FY26"
    assert result.data["notices"] == []


async def test_an_explicit_quarter_is_returned_despite_a_newer_one(api) -> None:
    api.events = [_newer_call(status="Live"), _event(2026, 3)]
    result = await _run(_adapter(api), quarter="Q3 FY26")
    assert result.sources == ["equibles"]
    assert result.data["event"]["quarter"] == "Q3 FY26"
    assert result.data["notices"] == []


# ── Document type, coverage and data state ─────────────────────────────────


async def test_a_filed_summary_is_not_called_a_transcript(api) -> None:
    api.filed_record = True
    result = await _run(_adapter(api))
    assert result.data["document_type"] == "filed_call_summary"
    assert result.metadata["document_type"] == "filed_call_summary"
    assert result.data["notices"] == [
        "This is the company's filed summary of the call, not a word-for-word transcript."
    ]


async def test_partial_and_presentation_only_recordings_are_noticed(api) -> None:
    api.events = [_event(2026, 3, partialRecording=True, presentationOnly=True)]
    result = await _run(_adapter(api))
    partial, presentation = result.data["notices"]
    assert partial.startswith("Partial recording:")
    assert presentation.startswith("Presentation only:")
    assert all(f"equibles: {n}" in result.warnings for n in result.data["notices"])
    assert {r["section"] for r in result.data["rows"]} == {"prepared_remarks"}
    assert not any(r.url.path.endswith("/questions") for r in api.requests)


async def test_the_server_labels_an_equibles_answer_as_reference_not_live(api) -> None:
    from showme.server import enforce_live_or_label_synthetic

    def _served(result):
        return enforce_live_or_label_synthetic("TRAN", {}, {
            "code": "TRAN", "data": result.data, "metadata": result.metadata,
            "sources": result.sources, "warnings": result.warnings,
        })

    served = _served(await _run(_adapter(api)))
    assert served["data_state"] == "reference"
    assert served["metadata"]["data_mode"] == "delayed_reference"
    assert served["data"]["status"] == "ok"
    assert _served(await _run(None))["data_state"] == "live"


async def test_a_quarter_not_on_file_falls_back(api) -> None:
    result = await _run(_adapter(api), quarter="Q1 FY19")
    _assert_release(result)
    assert any("no earnings call transcript on file for AAPL for FY2019 Q1" in w for w in result.warnings)


async def test_preferences_test_button_sends_a_bearer_header(monkeypatch) -> None:
    from showme.llm_providers import probe_data_key

    monkeypatch.setenv("EQUIBLES_API_KEY", KEY)
    seen: list[httpx.Request] = []

    def _answer(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"data": []})

    result = await probe_data_key("equibles", transport=httpx.MockTransport(_answer))
    assert result["ok"] is True
    assert seen[0].headers["Authorization"] == f"Bearer {KEY}"
    assert KEY not in repr(result)
