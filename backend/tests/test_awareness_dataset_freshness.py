"""Dataset freshness from Awareness ``GET /status`` (no network).

The fakes are the real v2 payloads saved under ``tests/fixtures/awareness_v2`` (``status.json`` is the
``/status`` envelope, ``news.json`` three real ``/news`` rows). They run through the real
``AwarenessClient`` over an ``httpx.MockTransport``. The clock is pinned to the sample's
``generated_at`` so the ages are the ones Awareness reported.
"""

from __future__ import annotations

import asyncio
import copy
import json
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from showme.engine.core.base_function import FunctionDeps
from showme.engine.data_sources.awareness import AwarenessClient
from showme.engine.data_sources.awareness import freshness
from showme.engine.data_sources.awareness.freshness import dataset_freshness, status_overview
from showme.engine.functions.calendar._common import aw_freshness
from showme.engine.functions.news.top import TOPFunction
from showme.server_routes import awareness_status

pytestmark = pytest.mark.real_awareness_status  # these tests exercise the real /status path, not the offline stub

FIXTURES = Path(__file__).parent / "fixtures" / "awareness_v2"
STATUS_PAYLOAD: dict[str, Any] = json.loads((FIXTURES / "status.json").read_text(encoding="utf-8"))
NEWS_PAYLOAD: dict[str, Any] = json.loads((FIXTURES / "news.json").read_text(encoding="utf-8"))
STATUS_PATH = "/v1/markets/status"
NEWS_PATH = "/v1/markets/news"
# The sample's meta.generated_at: 2026-11-28T23:50:27.981511Z. Pin the clock just after it.
SAMPLE_NOW = datetime(2026, 11, 28, 23, 50, 28, tzinfo=timezone.utc)


class StatusServer:
    """Serves ``/status`` (and optionally ``/news``), counting ``/status`` hits."""

    def __init__(self, status_payload: Any = None, *, status: int = 200, raises: Exception | None = None) -> None:
        self.status_payload = status_payload if status_payload is not None else copy.deepcopy(STATUS_PAYLOAD)
        self.status = status
        self.raises = raises
        self.status_hits = 0
        self.news_payload: Any = None

    def handler(self, request: httpx.Request) -> httpx.Response:
        if request.url.path == STATUS_PATH:
            self.status_hits += 1
            if self.raises is not None:
                raise self.raises
            if self.status != 200:
                return httpx.Response(self.status, json={"detail": "status is down"})
            return httpx.Response(200, json=self.status_payload)
        if request.url.path == NEWS_PATH and self.news_payload is not None:
            return httpx.Response(200, json=self.news_payload)
        return httpx.Response(404, json={"detail": f"no route {request.url.path}"})


def _client(server: StatusServer) -> AwarenessClient:
    return AwarenessClient("http://aw.test", transport=httpx.MockTransport(server.handler), autostart=False)


@pytest.fixture
def clock(monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    state: dict[str, Any] = {"utc": SAMPLE_NOW, "mono": 10_000.0}
    monkeypatch.setattr(freshness, "_utcnow", lambda: state["utc"])
    monkeypatch.setattr(freshness, "_monotonic", lambda: state["mono"])
    return state


def _run(coro: Any) -> Any:
    return asyncio.run(coro)


def _row(rows: list[dict[str, Any]], name: str) -> dict[str, Any]:
    return next(row for row in rows if row["dataset"] == name)


def test_news_is_reported_stale_even_though_every_provider_is_ok(clock: dict[str, Any]) -> None:
    server = StatusServer()
    rows = _run(dataset_freshness(_client(server), ("news",)))
    assert len(rows) == 1
    news = rows[0]
    assert news["status"] == "stale"
    assert news["status_reported"] == "stale"
    assert news["age_minutes"] == pytest.approx(127.3, abs=0.05)
    assert news["fresh_within_minutes"] == 120
    assert news["newest_at"] == "2026-11-28T21:43:10+00:00"
    assert news["live"] is False
    assert news["source"] == "awareness:/status"
    assert news["as_of"] == "2026-11-28T23:50:27.981511+00:00"
    assert [p["provider"] for p in news["providers"]] == ["news.feeds", "news.gnews"]
    assert all(p["status"] == "ok" for p in news["providers"])


def test_fresh_datasets_from_the_real_sample(clock: dict[str, Any]) -> None:
    rows = _run(dataset_freshness(_client(StatusServer()), ("econ", "corp", "sentiment.market")))
    econ, corp, market = (_row(rows, name) for name in ("econ", "corp", "sentiment.market"))
    assert econ["status"] == "fresh" and econ["live"] is True and econ["age_minutes"] < 1
    assert len(econ["providers"]) == 8
    assert corp["status"] == "fresh" and corp["fresh_within_minutes"] == 480
    assert market["status"] == "fresh"
    assert market["age_minutes"] == pytest.approx(1430.5, abs=0.05)
    assert market["fresh_within_minutes"] == 2880


def test_rows_come_back_in_the_requested_order_and_missing_datasets_are_unknown(clock: dict[str, Any]) -> None:
    rows = _run(dataset_freshness(_client(StatusServer()), ("sentiment.positioning", "sentiment.bogus")))
    assert [row["dataset"] for row in rows] == ["sentiment.positioning", "sentiment.bogus"]
    assert rows[0]["status"] == "fresh"
    bogus = rows[1]
    assert bogus["status"] == "unknown"
    assert bogus["reason"] == "awareness does not report this dataset"
    assert bogus["age_minutes"] is None and bogus["live"] is False


def test_an_unrecognised_status_word_is_unknown_not_fresh(clock: dict[str, Any]) -> None:
    payload = copy.deepcopy(STATUS_PAYLOAD)
    for row in payload["data"]:
        if row["dataset"] == "econ":
            row["status"] = "warming"
    rows = _run(dataset_freshness(_client(StatusServer(payload)), ("econ",)))
    assert rows[0]["status"] == "unknown"
    assert rows[0]["status_reported"] == "warming"


def test_age_is_recomputed_on_read_so_a_cached_reading_never_looks_current(clock: dict[str, Any]) -> None:
    server = StatusServer()
    client = _client(server)
    first = _run(dataset_freshness(client, ("econ",)))[0]
    assert first["status"] == "fresh"
    # Same cached snapshot, read the next day: the econ calendar's newest row is now far outside its window.
    clock["utc"] = datetime(2026, 11, 29, 10, 0, tzinfo=timezone.utc)
    later = _run(dataset_freshness(client, ("econ",)))[0]
    assert server.status_hits == 1
    assert later["status"] == "stale"
    assert later["status_reported"] == "fresh"
    assert later["age_minutes"] > 600
    assert later["live"] is False


def test_status_is_cached_for_a_minute_and_then_refetched(clock: dict[str, Any]) -> None:
    server = StatusServer()
    client = _client(server)
    _run(dataset_freshness(client, ("news",)))
    _run(dataset_freshness(client, ("econ", "corp")))
    assert server.status_hits == 1
    clock["mono"] += freshness.STATUS_TTL_S + 1
    _run(dataset_freshness(client, ("news",)))
    assert server.status_hits == 2


def test_a_failed_status_call_is_reported_with_its_reason_and_retried_after_the_short_ttl(clock: dict[str, Any]) -> None:
    server = StatusServer(status=503)
    client = _client(server)
    rows = _run(dataset_freshness(client, ("news", "econ")))
    assert [row["status"] for row in rows] == ["unknown", "unknown"]
    assert "HTTP 503" in rows[0]["reason"]
    assert rows[0]["age_minutes"] is None

    _run(dataset_freshness(client, ("news",)))
    assert server.status_hits == 1, "a failure is not hammered within the failure TTL"

    clock["mono"] += freshness.FAILURE_TTL_S + 1
    server.status = 200
    recovered = _run(dataset_freshness(client, ("news",)))
    assert server.status_hits == 2
    assert recovered[0]["status"] == "stale"


def test_an_unexpected_error_inside_the_status_call_never_escapes(clock: dict[str, Any]) -> None:
    server = StatusServer(raises=RuntimeError("boom"))
    rows = _run(dataset_freshness(_client(server), ("news",)))
    assert rows[0]["status"] == "unknown"
    assert rows[0]["reason"] == "awareness /status failed: RuntimeError"


def test_status_overview_lists_every_dataset_and_cooling_hosts(clock: dict[str, Any]) -> None:
    payload = copy.deepcopy(STATUS_PAYLOAD)
    payload["meta"]["cooling_hosts"] = {"news.feeds": {"until": "2026-11-28T23:55:00+00:00", "reason": "429"}}
    overview = _run(status_overview(_client(StatusServer(payload))))
    assert overview["ok"] is True
    assert [row["dataset"] for row in overview["datasets"]] == [row["dataset"] for row in STATUS_PAYLOAD["data"]]
    assert _row(overview["datasets"], "news")["status"] == "stale"
    assert overview["cooling_hosts"] == {"news.feeds": {"until": "2026-11-28T23:55:00+00:00", "reason": "429"}}
    assert overview["generated_at"] == "2026-11-28T23:50:27.981511+00:00"


def test_status_route_serves_the_overview_and_degrades_when_awareness_is_down(
    clock: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    server = StatusServer()
    monkeypatch.setattr(awareness_status, "get_awareness_client", lambda: _client(server))
    app = FastAPI()
    awareness_status.register(app, None)  # type: ignore[arg-type]  # register ignores deps
    body = TestClient(app).get("/api/awareness/status").json()
    assert body["ok"] is True
    assert _row(body["datasets"], "news")["status"] == "stale"

    down = StatusServer(status=503)
    monkeypatch.setattr(awareness_status, "get_awareness_client", lambda: _client(down))
    body = TestClient(app).get("/api/awareness/status").json()
    assert body["ok"] is False
    assert "HTTP 503" in body["reason"]
    assert body["datasets"] == []


def test_calendar_helper_reads_the_named_datasets_through_the_function_seam(clock: dict[str, Any]) -> None:
    fn = SimpleNamespace(_awareness=_client(StatusServer()))
    rows = _run(aw_freshness(fn, "econ", "corp"))
    assert [row["dataset"] for row in rows] == ["econ", "corp"]
    assert all(row["status"] == "fresh" for row in rows)


def test_top_news_is_marked_stale_with_its_dataset_row_and_a_cached_snapshot(clock: dict[str, Any]) -> None:
    server = StatusServer()
    server.news_payload = copy.deepcopy(NEWS_PAYLOAD)
    fn = TOPFunction(deps=FunctionDeps())
    fn._awareness = _client(server)
    result = _run(fn.execute(hours=24, limit=5))

    assert result.data["status"] == "ok"
    assert result.data["count"] == 3
    assert [row["dataset"] for row in result.data["dataset_freshness"]] == ["news"]
    assert result.data["dataset_freshness"][0]["status"] == "stale"
    assert result.metadata["stale_datasets"] == ["news"]
    assert result.metadata["live"] is False
    assert result.metadata["data_mode"] == "cached_snapshot"


def _news_status(news_row: dict[str, Any]) -> dict[str, Any]:
    payload = copy.deepcopy(STATUS_PAYLOAD)
    payload["data"] = [news_row if row["dataset"] == "news" else row for row in payload["data"]]
    return payload


def _top_with_status(clock: dict[str, Any], payload: Any = None, *, status: int = 200, at: datetime | None = None) -> Any:
    if at is not None:
        clock["utc"] = at
    server = StatusServer(payload, status=status)
    server.news_payload = copy.deepcopy(NEWS_PAYLOAD)
    fn = TOPFunction(deps=FunctionDeps())
    fn._awareness = _client(server)
    return _run(fn.execute(hours=24, limit=5))


def test_top_news_reported_stale_stays_stale_even_inside_its_window(clock: dict[str, Any]) -> None:
    # Awareness says stale; the newest item is 47 minutes old, inside the 120 minute window. The reported verdict wins.
    result = _top_with_status(clock, at=datetime(2026, 11, 28, 22, 30, tzinfo=timezone.utc))

    assert result.data["dataset_freshness"][0]["status"] == "stale"
    assert result.data["dataset_freshness"][0]["status_reported"] == "stale"
    assert result.metadata["live"] is False
    assert result.metadata["data_mode"] == "cached_snapshot"


def test_top_news_reported_fresh_that_ages_past_its_window_is_stale(clock: dict[str, Any]) -> None:
    payload = _news_status(
        {**next(r for r in STATUS_PAYLOAD["data"] if r["dataset"] == "news"), "status": "fresh"}
    )
    # Awareness reported fresh at 23:50 (age 127 min, window 120): judged against the clock now it is stale.
    result = _top_with_status(clock, payload)

    assert result.data["dataset_freshness"][0]["status"] == "stale"
    assert result.data["dataset_freshness"][0]["reason"].startswith("newest row is")
    assert result.metadata["live"] is False


def test_top_news_reported_fresh_inside_its_window_is_live(clock: dict[str, Any]) -> None:
    payload = _news_status(
        {**next(r for r in STATUS_PAYLOAD["data"] if r["dataset"] == "news"), "status": "fresh"}
    )
    result = _top_with_status(clock, payload, at=datetime(2026, 11, 28, 22, 30, tzinfo=timezone.utc))

    assert result.data["dataset_freshness"][0]["status"] == "fresh"
    assert result.metadata["stale_datasets"] == []
    assert result.metadata["unverified_datasets"] == []
    assert result.metadata["live"] is True
    assert result.metadata["data_mode"] == "live_official"


def test_top_news_empty_dataset_is_not_presented_as_live(clock: dict[str, Any]) -> None:
    payload = _news_status(
        {**next(r for r in STATUS_PAYLOAD["data"] if r["dataset"] == "news"), "status": "empty"}
    )
    result = _top_with_status(clock, payload)

    assert result.data["dataset_freshness"][0]["status"] == "empty"
    assert result.metadata["unverified_datasets"] == ["news"]
    assert result.metadata["stale_datasets"] == []
    assert result.metadata["live"] is False
    assert result.metadata["data_mode"] == "cached_snapshot"
    assert any("dataset news is empty" in warning for warning in result.warnings)


def test_top_news_unrecognised_dataset_status_is_unverified_not_live(clock: dict[str, Any]) -> None:
    payload = _news_status(
        {**next(r for r in STATUS_PAYLOAD["data"] if r["dataset"] == "news"), "status": "partially_ok"}
    )
    result = _top_with_status(clock, payload)

    assert result.data["dataset_freshness"][0]["status"] == "unknown"
    assert result.metadata["unverified_datasets"] == ["news"]
    assert result.metadata["live"] is False


def test_top_news_is_not_live_when_status_cannot_be_read(clock: dict[str, Any]) -> None:
    result = _top_with_status(clock, status=503)

    assert result.data["dataset_freshness"][0]["status"] == "unknown"
    assert "HTTP 503" in result.data["dataset_freshness"][0]["reason"]
    assert result.metadata["unverified_datasets"] == ["news"]
    assert result.metadata["live"] is False
    assert result.metadata["data_mode"] == "cached_snapshot"


def test_with_dataset_freshness_folds_a_stale_calendar_dataset_into_the_result(clock: dict[str, Any]) -> None:
    from showme.engine.core.base_function import FunctionResult
    from showme.engine.data_sources.awareness.freshness import with_dataset_freshness

    payload = copy.deepcopy(STATUS_PAYLOAD)
    payload["data"] = [{**r, "status": "stale"} if r["dataset"] == "econ" else r for r in payload["data"]]
    rows = _run(dataset_freshness(_client(StatusServer(payload)), ("econ",)))
    result = FunctionResult(
        code="ECO",
        instrument=None,
        data={"status": "ok", "dataset_freshness": rows},
        metadata={"live": True, "data_mode": "live_official"},
        warnings=["already here"],
    )
    out = with_dataset_freshness(result)

    assert out.metadata["live"] is False
    assert out.metadata["data_mode"] == "cached_snapshot"
    assert out.metadata["stale_datasets"] == ["econ"]
    assert out.warnings == ["already here", "dataset econ is stale: awareness reports the dataset as stale"]


def test_with_dataset_freshness_keeps_a_provider_unavailable_mode(clock: dict[str, Any]) -> None:
    from showme.engine.core.base_function import FunctionResult
    from showme.engine.data_sources.awareness.freshness import with_dataset_freshness

    rows = _run(dataset_freshness(_client(StatusServer(status=503)), ("corp",)))
    result = FunctionResult(
        code="ERN", instrument=None, data={"dataset_freshness": rows},
        metadata={"live": False, "data_mode": "provider_unavailable"},
    )
    out = with_dataset_freshness(result)

    assert out.metadata["data_mode"] == "provider_unavailable"
    assert out.metadata["unverified_datasets"] == ["corp"]
