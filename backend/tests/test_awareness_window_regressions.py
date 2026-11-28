"""Provider contract regressions: long windows, empty results and numeric bounds."""
from __future__ import annotations

import asyncio
from datetime import date, timedelta

import httpx
import pytest

from showme.engine.data_sources.awareness import AwarenessClient, AwarenessResponse, AwarenessUnavailable
from showme.engine.functions.calendar._common import parse_int
from showme.engine.functions.comm.meet import MEETFunction


@pytest.mark.parametrize("ahead,back", [(90, 30), (180, 7), (180, 30), (365, 90)])
def test_calendar_windows_cover_every_day_without_exceeding_provider_limit(ahead, back):
    start = date(2026, 11, 16) - timedelta(days=back)
    end = date(2026, 11, 16) + timedelta(days=ahead)
    windows = []

    def handler(request):
        params = request.url.params
        lo, hi = date.fromisoformat(params["from"]), date.fromisoformat(params["to"])
        windows.append((lo, hi))
        if (hi - lo).days > 120:
            return httpx.Response(422, json={"detail": "window too large (max 120 days)"})
        assert params["countries"] == "TR,US"
        assert params["min_importance"] == "2"
        rows = [{"id": d.isoformat(), "scheduled_at": d.isoformat() + "T10:00:00Z"}
                for d in (lo + timedelta(days=i) for i in range((hi - lo).days + 1))]
        return httpx.Response(200, json={"data": rows, "meta": {
            "providers": [{"provider": "econ.test", "status": "down" if lo == start else "ok"}],
            "notes": ["source coverage is partial"], "generated_at": "2026-11-16T00:00:00Z",
        }})

    client = AwarenessClient("http://aw.test", transport=httpx.MockTransport(handler), autostart=False)
    query = {"from": start.isoformat(), "to": end.isoformat(), "countries": "TR,US", "min_importance": 2}
    result = asyncio.run(client.get("/calendar/economic", query))
    covered = [lo + timedelta(days=i) for lo, hi in sorted(windows) for i in range((hi - lo).days + 1)]
    assert covered == [start + timedelta(days=i) for i in range((end - start).days + 1)]
    assert len(result.data) == len(covered)
    assert result.stale_providers == ["econ.test"]
    assert result.notes == ["source coverage is partial"]
    assert query["to"] == end.isoformat(), "caller params must not be mutated"


def test_calendar_failed_chunk_is_not_silently_served_as_complete():
    calls = []

    def handler(request):
        calls.append(request.url.params["from"])
        if request.url.params["from"] != "2026-01-01":
            return httpx.Response(503, json={"detail": "storage unavailable"})
        return httpx.Response(200, json={"data": [{"id": "first"}], "meta": {}})

    client = AwarenessClient("http://aw.test", transport=httpx.MockTransport(handler), autostart=False)
    with pytest.raises(AwarenessUnavailable, match="storage unavailable"):
        asyncio.run(client.get("/v1/markets/calendar/economic", {"from": "2026-01-01", "to": "2026-10-01"}))
    assert len(calls) > 1


@pytest.mark.parametrize("value", ["inf", "-inf", "1e309", float("inf"), float("nan"), "bad", None])
def test_calendar_integer_parser_rejects_nonfinite_values(value):
    assert parse_int(value, default=7, floor=1, ceiling=60) == 7


@pytest.mark.parametrize("meta", [[], "invalid", {"providers": [None]}, {"notes": "bad"}])
def test_invalid_awareness_metadata_is_a_provider_error(meta):
    def handler(request):
        return httpx.Response(200, json={"data": [], "meta": meta})

    client = AwarenessClient("http://aw.test", transport=httpx.MockTransport(handler), autostart=False)
    with pytest.raises(AwarenessUnavailable):
        asyncio.run(client.get("/news"))


def test_never_collected_provider_is_not_live():
    result = AwarenessResponse([], {"providers": [{"provider": "econ.test", "status": "never"}]})
    assert result.stale_providers == ["econ.test"]


class _EmptyService:
    async def get(self, path, params=None):
        return AwarenessResponse([], {"providers": [{"provider": "test", "status": "ok"}]})


def test_meet_country_shortfall_on_successful_empty_response_is_not_an_outage():
    fn = MEETFunction()
    fn._awareness = _EmptyService()
    result = asyncio.run(fn.execute(countries="TR", mode="calendar"))
    assert result.data["status"] == "empty"
    assert "did not answer" not in result.data["reason"]
    assert result.data["meta"]["failed_calls"] == []
    assert any("gate shortfall" in warning for warning in result.warnings)


def test_meet_wire_with_headlines_reports_ok():
    from datetime import UTC, datetime

    class Service(_EmptyService):
        async def get(self, path, params=None):
            return AwarenessResponse([{
                "id": "article", "title": "Turkey signs trade agreement", "url": "https://example.test/trade",
                "published_at": datetime.now(UTC).isoformat(), "topics": ["trade_tariffs"],
                "importance": 80, "publisher_name": "Test wire", "countries": ["TR"],
            }], {"providers": [{"provider": "news.test", "status": "ok"}]})

    fn = MEETFunction()
    fn._awareness = Service()
    result = asyncio.run(fn.execute(mode="wire"))
    assert result.data["rows"]
    assert result.data["status"] == "ok"


def test_meet_followed_symbols_use_awareness_entity_names():
    from showme.engine.functions.comm import meet

    seen = []

    class Service(_EmptyService):
        async def get(self, path, params=None):
            seen.append((path, params))
            return await super().get(path, params)

    meet._SYMBOL_NEWS_CACHE = None
    fn = MEETFunction()
    fn._awareness = Service()
    try:
        asyncio.run(fn.execute(mode="wire", symbols="BTCUSDT,ETH-USD,BRK.B,THYAO.IS"))
        query = next(params for path, params in seen if "symbols" in params)
        assert set(query["symbols"].split(",")) == {"BTC", "ETH", "BRK-B", "THYAO.IS"}
    finally:
        meet._SYMBOL_NEWS_CACHE = None


def test_news_observation_time_uses_publication_not_service_generation():
    from datetime import UTC, datetime
    from showme.function_contracts import _observation_as_of

    retrieved = datetime(2026, 11, 16, 12, tzinfo=UTC)
    rows = [{"published_at": "2026-11-15T10:00:00Z"}, {"published_at": "2026-11-16T11:59:59Z"},
            {"published_at": "2026-11-17T00:00:00Z"}]
    assert _observation_as_of({}, {"generated_at": retrieved.isoformat()}, rows, retrieved) == "2026-11-15T10:00:00+00:00"
