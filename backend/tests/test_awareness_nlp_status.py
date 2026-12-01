"""The news language-model block (``meta.nlp`` of Awareness ``GET /status``) on the news freshness row.

Shape as Awareness defines it (feat/markets-v2, commit "nlp health block"): ``pipeline``, ``pipeline_error``,
``sentiment{requested, active, fallback, fallback_reason}``, ``learned{state, model, embed_model, error}``,
``degraded`` and ``reasons[{code, message}]``. A degraded block adds Awareness's reason messages to the warnings;
it never turns live news into a cached snapshot. No network: the real v2 ``/status`` sample over a MockTransport.
"""

# The clock fixture is imported from the shared Awareness status test helpers; pytest injects it by
# name, so each test parameter named clock is that fixture, not a redefinition.
# ruff: noqa: F811

from __future__ import annotations

import copy
from datetime import datetime, timezone
from typing import Any

import pytest

from showme.engine.core.base_function import FunctionDeps
from showme.engine.data_sources.awareness.freshness import (
    dataset_freshness,
    freshness_verdict,
    normalise_nlp,
    nlp_warnings,
    status_overview,
)
from showme.engine.functions.news.top import TOPFunction

from tests.test_awareness_dataset_freshness import (  # noqa: F401  (clock is a fixture)
    NEWS_PAYLOAD,
    STATUS_PAYLOAD,
    StatusServer,
    _client,
    _run,
    clock,
)

pytestmark = pytest.mark.real_awareness_status

FALLBACK_REASON = "OSError: ProsusAI/finbert is not a local folder and no network"
DEGRADED_NLP: dict[str, Any] = {
    "pipeline": "ready",
    "pipeline_error": None,
    "sentiment": {
        "requested": "auto",
        "active": "lexicon:aw-fin-1",
        "fallback": True,
        "fallback_reason": FALLBACK_REASON,
    },
    "learned": {
        "state": "unavailable",
        "model": None,
        "embed_model": "intfloat/multilingual-e5-small",
        "error": "OSError: no network",
    },
    "degraded": True,
    "reasons": [
        {
            "code": "sentiment_fallback",
            "message": f"sentiment from lexicon fallback: FinBERT not loaded ({FALLBACK_REASON})",
        },
        {"code": "learned_unavailable", "message": "learned relevance models unavailable: OSError: no network"},
    ],
}
BUILDING_NLP: dict[str, Any] = {
    "pipeline": "building",
    "pipeline_error": None,
    "sentiment": {"requested": "auto", "active": None, "fallback": False, "fallback_reason": None},
    "learned": {"state": "not_loaded", "model": None, "embed_model": "intfloat/multilingual-e5-small", "error": None},
    "degraded": False,
    "reasons": [],
}


def _status_with(nlp: Any, *, news_status: str | None = None) -> dict[str, Any]:
    payload = copy.deepcopy(STATUS_PAYLOAD)
    if nlp is not None:
        payload["meta"]["nlp"] = copy.deepcopy(nlp)
    if news_status is not None:
        payload["data"] = [
            {**row, "status": news_status} if row["dataset"] == "news" else row for row in payload["data"]
        ]
    return payload


def test_normalise_keeps_every_key_and_awareness_reason_messages() -> None:
    out = normalise_nlp(DEGRADED_NLP)

    assert out is not None
    assert out["pipeline"] == "ready"
    assert out["sentiment"] == {
        "requested": "auto",
        "active": "lexicon:aw-fin-1",
        "fallback": True,
        "fallback_reason": FALLBACK_REASON,
    }
    assert out["learned"]["state"] == "unavailable"
    assert out["degraded"] is True
    assert [r["code"] for r in out["reasons"]] == ["sentiment_fallback", "learned_unavailable"]
    assert nlp_warnings(out) == [r["message"] for r in DEGRADED_NLP["reasons"]]


def test_an_absent_or_malformed_block_is_none_never_a_guessed_state() -> None:
    assert normalise_nlp(None) is None
    assert normalise_nlp("ready") is None
    assert nlp_warnings(None) == []


def test_a_listed_reason_is_degraded_even_if_the_flag_is_missing() -> None:
    out = normalise_nlp({"reasons": [{"code": "pipeline_unavailable", "message": ""}]})

    assert out is not None and out["degraded"] is True
    # An empty message falls back to the code, so the warning is never blank.
    assert nlp_warnings(out) == ["pipeline unavailable"]


def test_a_malformed_reasons_value_never_raises() -> None:
    for bad in (1, True, "sentiment_fallback", {"code": "x"}):
        out = normalise_nlp({"pipeline": "ready", "reasons": bad})
        assert out is not None and out["reasons"] == [] and out["degraded"] is False


def test_a_failure_stated_only_in_the_fields_still_warns_in_awareness_wording() -> None:
    out = normalise_nlp(
        {
            "pipeline": "unavailable",
            "pipeline_error": "OSError: model load failed",
            "sentiment": {"fallback": True, "fallback_reason": "OSError: no network"},
            "learned": {"state": "unavailable", "error": "OSError: no network"},
            "degraded": False,
            "reasons": [],
        }
    )

    assert out is not None and out["degraded"] is True
    assert [r["code"] for r in out["reasons"]] == ["pipeline_unavailable", "sentiment_fallback", "learned_unavailable"]
    assert nlp_warnings(out) == [
        "news pipeline unavailable: OSError: model load failed",
        "sentiment from lexicon fallback: FinBERT not loaded (OSError: no network)",
        "learned relevance models unavailable: OSError: no network",
    ]


def test_off_disabled_and_not_loaded_are_not_degraded() -> None:
    out = normalise_nlp(
        {"pipeline": "off", "sentiment": {"fallback": False}, "learned": {"state": "disabled"}, "degraded": False, "reasons": []}
    )
    assert out is not None and out["degraded"] is False and out["reasons"] == []


def test_the_status_route_failure_shape_has_an_nlp_key(monkeypatch: pytest.MonkeyPatch) -> None:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from showme.server_routes import awareness_status

    def boom() -> Any:
        raise RuntimeError("client unavailable")

    monkeypatch.setattr(awareness_status, "get_awareness_client", boom)
    app = FastAPI()
    awareness_status.register(app, None)  # type: ignore[arg-type]  # register ignores deps
    body = TestClient(app).get("/api/awareness/status").json()
    assert body["ok"] is False and body["nlp"] is None


def test_starting_models_are_not_degraded_and_add_no_warning() -> None:
    out = normalise_nlp(BUILDING_NLP)

    assert out is not None and out["pipeline"] == "building" and out["degraded"] is False
    assert nlp_warnings(out) == []


def test_only_the_news_row_carries_the_block(clock: dict[str, Any]) -> None:
    rows = _run(dataset_freshness(_client(StatusServer(_status_with(DEGRADED_NLP))), ("news", "econ")))

    news, econ = rows
    assert news["nlp"]["sentiment"]["active"] == "lexicon:aw-fin-1"
    assert "nlp" not in econ


def test_an_older_awareness_without_the_block_reports_nlp_none(clock: dict[str, Any]) -> None:
    rows = _run(dataset_freshness(_client(StatusServer(_status_with(None))), ("news",)))

    assert rows[0]["nlp"] is None
    assert freshness_verdict(rows)["warnings"] == ["dataset news is stale: awareness reports the dataset as stale"]


def test_an_unreadable_status_still_gives_the_news_row_an_nlp_key(clock: dict[str, Any]) -> None:
    rows = _run(dataset_freshness(_client(StatusServer(status=503)), ("news",)))

    assert rows[0]["status"] == "unknown"
    assert rows[0]["nlp"] is None


def _top(clock: dict[str, Any], payload: dict[str, Any]) -> Any:
    # Inside the news window, so a fresh news dataset is live.
    clock["utc"] = datetime(2026, 11, 28, 22, 30, tzinfo=timezone.utc)
    server = StatusServer(payload)
    server.news_payload = copy.deepcopy(NEWS_PAYLOAD)
    fn = TOPFunction(deps=FunctionDeps())
    fn._awareness = _client(server)
    return _run(fn.execute(hours=24, limit=5))


def test_top_with_degraded_models_stays_live_and_warns_with_awareness_messages(clock: dict[str, Any]) -> None:
    result = _top(clock, _status_with(DEGRADED_NLP, news_status="fresh"))

    assert result.metadata["live"] is True
    assert result.metadata["data_mode"] == "live_official"
    assert result.data["dataset_freshness"][0]["nlp"]["degraded"] is True
    for reason in DEGRADED_NLP["reasons"]:
        assert reason["message"] in result.warnings


def test_top_while_models_load_has_no_model_warning(clock: dict[str, Any]) -> None:
    result = _top(clock, _status_with(BUILDING_NLP, news_status="fresh"))

    assert result.metadata["live"] is True
    assert result.data["dataset_freshness"][0]["nlp"]["pipeline"] == "building"
    assert not [w for w in result.warnings if "FinBERT" in w or "language model" in w]


def test_status_overview_carries_the_block(clock: dict[str, Any]) -> None:
    overview = _run(status_overview(_client(StatusServer(_status_with(DEGRADED_NLP)))))

    assert overview["nlp"]["degraded"] is True
    down = _run(status_overview(_client(StatusServer(status=503))))
    assert down["nlp"] is None
