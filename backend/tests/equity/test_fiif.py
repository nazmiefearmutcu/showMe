"""FIIF — India institutional flows: registration, NSE parsing, cache, history and honesty.

The NSE feed is never called. The adapter tests use an httpx MockTransport and
the function tests inject a fake adapter. Each test gets its own SHOWME_HOME, so
the stored history and the disk cache never leak between tests.
"""

from __future__ import annotations

import asyncio
import datetime as dt
import json
from pathlib import Path
from typing import Any

import httpx
import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.equity import nse_fiidii_adapter as adapter_mod
from showme.engine.data_sources.equity.nse_fiidii_adapter import (
    FiiDiiProviderError,
    NseFiiDiiAdapter,
    load_history,
    parse_payload,
    record_session,
)
from showme.engine.functions.equity.fiif import FIIFFunction
from showme.manifest.seeds.fiif_seed import fiif as fiif_manifest

FIXTURE = Path(__file__).parent / "fixtures" / "nse_fiidii_latest.json"


@pytest.fixture(autouse=True)
def _isolated_home(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path / "home"))
    yield


def _fixture_payload() -> list[dict[str, Any]]:
    return json.loads(FIXTURE.read_text(encoding="utf-8"))


def _record(day: int, fii_net: str | None = "100.00", dii_net: str | None = "-50.00") -> dict[str, Any]:
    """A parsed session. ``None`` for a net means the FII leg is absent (a gap), not a derived zero."""
    trade = dt.date(2026, 11, 1) + dt.timedelta(days=day)
    fii_item: dict[str, Any] = {
        "buyValue": "1000" if fii_net is not None else None,
        "category": "FII/FPI",
        "date": trade.strftime("%d-%b-%Y"),
        "netValue": fii_net,
        "sellValue": "900" if fii_net is not None else None,
    }
    return parse_payload(
        [
            fii_item,
            {
                "buyValue": "500",
                "category": "DII",
                "date": trade.strftime("%d-%b-%Y"),
                "netValue": dii_net,
                "sellValue": "550",
            },
        ]
    )


class FakeAdapter:
    """Serves one canned session (or an outage) the way NseFiiDiiAdapter does."""

    def __init__(self, record: dict[str, Any] | None = None, *, error: Exception | None = None, state: str = "fresh"):
        self.record = record
        self.error = error
        self.state = state
        self.calls = 0

    async def fetch_latest(self) -> tuple[dict[str, Any] | None, str, str]:
        self.calls += 1
        if self.error is not None:
            raise self.error
        return self.record, self.state, "2026-11-28T18:00:00+00:00"


def _client(handler) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


def _run(coro):
    return asyncio.run(coro)


def _ok_json_handler(payload):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, json=payload)

    return handler


# ---------------------------------------------------------------- registration


def test_fiif_is_registered_with_the_function_registry() -> None:
    assert FunctionRegistry.get("FIIF") is not None
    assert FunctionRegistry.get("FIIF") is FIIFFunction


def test_fiif_manifest_declares_no_dead_inputs() -> None:
    names = [spec.name for spec in fiif_manifest.inputs]
    assert names == ["lookback"]


def test_fiif_class_has_a_one_line_description() -> None:
    assert FIIFFunction.description and "\n" not in FIIFFunction.description


# --------------------------------------------------------------------- parsing


def test_recorded_fixture_parses_to_the_published_session() -> None:
    record = parse_payload(_fixture_payload())
    assert record == {
        "date": "2026-11-27",
        "fii": {"buy": 14259.45, "sell": 12625.12, "net": 1634.33},
        "dii": {"buy": 17263.65, "sell": 17820.07, "net": -556.42},
    }


def test_empty_payload_means_not_published_yet() -> None:
    assert parse_payload([]) is None


def test_unexpected_payload_shape_is_a_provider_error() -> None:
    with pytest.raises(FiiDiiProviderError):
        parse_payload({"error": "blocked"})


def test_payload_without_recognisable_rows_is_a_provider_error() -> None:
    with pytest.raises(FiiDiiProviderError):
        parse_payload([{"category": "MF", "date": "27-Nov-2026", "netValue": "1"}])


def test_missing_net_is_derived_from_buy_and_sell_and_missing_legs_stay_null() -> None:
    record = parse_payload(
        [
            {"category": "FII/FPI", "date": "27-Nov-2026", "buyValue": "100.5", "sellValue": "40.25", "netValue": None},
            {"category": "DII", "date": "27-Nov-2026", "buyValue": "abc", "sellValue": "10", "netValue": "-"},
        ]
    )
    assert record is not None
    assert record["fii"]["net"] == pytest.approx(60.25)
    assert record["dii"]["buy"] is None
    assert record["dii"]["net"] is None  # never zero


def test_a_missing_side_is_reported_as_gaps_not_zeros() -> None:
    record = parse_payload([{"category": "DII", "date": "27-Nov-2026", "buyValue": "1", "sellValue": "2", "netValue": "-1"}])
    assert record is not None
    assert record["fii"] == {"buy": None, "sell": None, "net": None}


# --------------------------------------------------------------------- adapter


def test_adapter_fetches_the_feed_and_caches_a_published_session_until_the_next_publication_window() -> None:
    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(str(request.url))
        assert request.headers["User-Agent"] == adapter_mod.USER_AGENT
        return httpx.Response(200, json=_fixture_payload())

    # Saturday 28 Nov 2026, 17:30 IST: the newest due session is Friday 27 Nov, already published.
    now = dt.datetime(2026, 11, 28, 12, 0, tzinfo=dt.UTC)
    adapter = NseFiiDiiAdapter(http_client=_client(handler), clock=lambda: now)
    record, state, _ = _run(adapter.fetch_latest())
    assert state == "fresh"
    assert record is not None and record["date"] == "2026-11-27"

    # Served from disk all weekend: the next window is Monday 30 Nov 18:00 IST (12:30 UTC).
    later = NseFiiDiiAdapter(http_client=_client(handler), clock=lambda: now + dt.timedelta(hours=26))
    record2, state2, _ = _run(later.fetch_latest())
    assert state2 == "cached"
    assert record2 == record
    assert len(calls) == 1  # the second call never reached the network

    cache = json.loads(adapter_mod._cache_file().read_text(encoding="utf-8"))
    assert cache["expires"] == dt.datetime(2026, 11, 30, 12, 30, tzinfo=dt.UTC).timestamp()


def test_published_session_is_refetched_once_the_evening_window_of_the_next_trading_day_opens() -> None:
    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(str(request.url))
        return httpx.Response(200, json=_fixture_payload())

    seed_time = dt.datetime(2026, 11, 28, 12, 0, tzinfo=dt.UTC)
    _run(NseFiiDiiAdapter(http_client=_client(handler), clock=lambda: seed_time).fetch_latest())
    # Monday 30 Nov 18:15 IST: Monday's session is due, and the cached Friday session is not it.
    monday_evening = dt.datetime(2026, 11, 30, 12, 45, tzinfo=dt.UTC)
    _, state, _ = _run(
        NseFiiDiiAdapter(http_client=_client(handler), clock=lambda: monday_evening).fetch_latest()
    )
    assert state == "fresh"
    assert len(calls) == 2


def test_a_session_older_than_the_one_due_is_retried_soon_not_cached_for_a_day() -> None:
    now = dt.datetime(2026, 11, 30, 12, 45, tzinfo=dt.UTC)  # Monday 18:15 IST
    record = {"date": "2026-11-27"}
    expires = adapter_mod.cache_expiry(now, record)
    assert expires == pytest.approx(now.timestamp() + adapter_mod.NOT_PUBLISHED_RETRY_S)


def test_todays_session_after_the_window_is_cached_until_the_next_window() -> None:
    now = dt.datetime(2026, 11, 30, 12, 45, tzinfo=dt.UTC)  # Monday 18:15 IST
    expires = adapter_mod.cache_expiry(now, {"date": "2026-11-30"})
    assert expires == dt.datetime(2026, 12, 1, 12, 30, tzinfo=dt.UTC).timestamp()  # Tuesday 18:00 IST


@pytest.mark.parametrize(
    ("ist_now", "expected_session", "next_window"),
    [
        (dt.datetime(2026, 11, 30, 10, 0), dt.date(2026, 11, 27), dt.datetime(2026, 11, 30, 18, 0)),
        (dt.datetime(2026, 11, 30, 19, 0), dt.date(2026, 11, 30), dt.datetime(2026, 12, 1, 18, 0)),
        (dt.datetime(2026, 11, 27, 19, 0), dt.date(2026, 11, 27), dt.datetime(2026, 11, 30, 18, 0)),
        (dt.datetime(2026, 11, 28, 9, 0), dt.date(2026, 11, 27), dt.datetime(2026, 11, 30, 18, 0)),
        (dt.datetime(2026, 11, 30, 17, 59), dt.date(2026, 11, 27), dt.datetime(2026, 11, 30, 18, 0)),
    ],
)
def test_trading_day_and_publication_window_follow_indian_time(
    ist_now: dt.datetime, expected_session: dt.date, next_window: dt.datetime
) -> None:
    now = ist_now.replace(tzinfo=adapter_mod.IST).astimezone(dt.UTC)
    assert adapter_mod.expected_session_date(now) == expected_session
    assert adapter_mod.next_publication_window(now) == next_window.replace(tzinfo=adapter_mod.IST).astimezone(dt.UTC)


def test_non_json_answer_is_reported_as_blocked_access_not_as_data() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text="<html>Access Denied</html>", headers={"content-type": "text/html"})

    adapter = NseFiiDiiAdapter(http_client=_client(handler), use_disk_cache=False)
    with pytest.raises(FiiDiiProviderError, match="non-JSON"):
        _run(adapter.fetch_latest())


def test_http_refusal_without_cache_raises_provider_error() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(403, text="denied")

    adapter = NseFiiDiiAdapter(http_client=_client(handler), use_disk_cache=False)
    with pytest.raises(FiiDiiProviderError):
        _run(adapter.fetch_latest())


def test_network_outage_serves_the_last_cached_session_as_stale() -> None:
    now = dt.datetime(2026, 11, 28, 12, 0, tzinfo=dt.UTC)
    seed = NseFiiDiiAdapter(http_client=_client(_ok_json_handler(_fixture_payload())), clock=lambda: now)
    _run(seed.fetch_latest())

    def down(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("no route")

    # Tuesday 1 Dec: the Friday session's cache expired at Monday's 18:00 IST window, so NSE is asked.
    later = NseFiiDiiAdapter(http_client=_client(down), clock=lambda: now + dt.timedelta(days=3))
    record, state, _ = _run(later.fetch_latest())
    assert state == "stale"
    assert record is not None and record["date"] == "2026-11-27"


def test_empty_feed_is_cached_briefly_as_not_published() -> None:
    now = dt.datetime(2026, 11, 28, 12, 0, tzinfo=dt.UTC)
    adapter = NseFiiDiiAdapter(http_client=_client(_ok_json_handler([])), clock=lambda: now)
    record, state, _ = _run(adapter.fetch_latest())
    assert record is None
    assert state == "fresh"


# --------------------------------------------------------------------- history


def test_history_is_idempotent_per_trade_date_and_sorted() -> None:
    record_session(_record(1), "2026-11-02T18:00:00+00:00")
    record_session(_record(0), "2026-11-01T18:00:00+00:00")
    stored = record_session(_record(1, fii_net="200.00"), "2026-11-02T19:00:00+00:00")
    assert [day["date"] for day in stored] == ["2026-11-01", "2026-11-02"]
    assert stored[-1]["fii"]["net"] == 200.0


def test_unreadable_history_file_reads_as_no_history() -> None:
    from showme.app_paths import state_path

    state_path(adapter_mod.HISTORY_FILE).write_text("{not json", encoding="utf-8")
    assert load_history() == []


# -------------------------------------------------------------------- function


def _run_fn(adapter: Any, **params: Any):
    fn = FIIFFunction()
    fn._fiidii_adapter = adapter  # type: ignore[attr-defined]
    return _run(fn.execute(None, **params))


def test_first_session_is_served_with_collection_start_and_null_rolling_sums() -> None:
    result = _run_fn(FakeAdapter(_record(0)))
    data = result.data
    assert data["status"] == "ok"
    assert data["as_of"] == "2026-11-01"
    assert data["collecting_since"] == "2026-11-01"
    assert data["history_sessions"] == 1
    assert data["latest"]["fii_net"] == 100.0
    assert data["latest"]["dii_net"] == -50.0
    assert data["latest"]["combined_net"] == 50.0
    assert data["rolling"]["fii_net_5d"] is None
    assert data["rolling"]["fii_net_20d"] is None
    assert data["unit"] == "INR crore"
    assert result.sources == ["nse:api/fiidiiTradeReact"]


def test_rolling_five_day_sum_appears_after_five_collected_sessions() -> None:
    for day in range(4):
        record_session(_record(day, fii_net=str(10 * (day + 1))), "2026-11-01T18:00:00+00:00")
    result = _run_fn(FakeAdapter(_record(4, fii_net="50")))
    rolling = result.data["rolling"]
    assert rolling["sessions_collected"] == 5
    assert rolling["fii_net_5d"] == pytest.approx(150.0)
    assert rolling["fii_net_20d"] is None


def test_cumulative_sum_is_a_gap_on_a_session_without_a_net() -> None:
    record_session(_record(0, fii_net="10"), "t")
    record_session(_record(1, fii_net=None), "t")
    result = _run_fn(FakeAdapter(_record(2, fii_net="5")))
    rows = result.data["history"]
    assert [row["fii_cum"] for row in rows] == [10.0, None, 15.0]
    assert rows[1]["fii_net"] is None
    assert rows[1]["combined_net"] is None


def test_lookback_limits_the_rows_served_but_not_the_rolling_sums() -> None:
    for day in range(25):
        record_session(_record(day), "t")
    result = _run_fn(FakeAdapter(_record(25)), lookback="20D")
    assert len(result.data["history"]) == 20
    assert result.data["history_sessions"] == 26
    assert result.data["rolling"]["sessions_collected"] == 26


def test_invalid_lookback_is_an_input_error_before_any_fetch() -> None:
    adapter = FakeAdapter(_record(0))
    result = _run_fn(adapter, lookback="10Y")
    assert result.data["status"] == "input_error"
    assert adapter.calls == 0


def test_outage_without_history_is_provider_unavailable_with_no_rows() -> None:
    result = _run_fn(FakeAdapter(error=FiiDiiProviderError("NSE FII/DII feed unreachable")))
    assert result.data["status"] == "provider_unavailable"
    assert result.data["history"] == []
    assert result.data["latest"] is None
    assert result.metadata["provider_errors"]


def test_outage_with_stored_history_serves_it_flagged_stale() -> None:
    record_session(_record(0), "t")
    result = _run_fn(FakeAdapter(error=FiiDiiProviderError("down")))
    assert result.data["status"] == "ok"
    assert result.data["cache_state"] == "stale"
    assert result.data["as_of"] == "2026-11-01"
    assert result.warnings and "2026-11-01" in result.warnings[0]


def test_unpublished_session_is_not_published_and_keeps_stored_history() -> None:
    record_session(_record(0), "t")
    result = _run_fn(FakeAdapter(None))
    assert result.data["status"] == "not_published"
    assert "not published" in result.data["reason"]
    assert len(result.data["history"]) == 1


def test_stale_cached_session_adds_a_warning_naming_the_fetch_time() -> None:
    result = _run_fn(FakeAdapter(_record(0), state="stale"))
    assert result.data["cache_state"] == "stale"
    assert result.warnings
    assert result.metadata["data_mode"] == "cached_snapshot"


# ------------------------------------------------------------- review fixes


def test_cached_not_published_answer_is_not_served_as_stale_during_an_outage() -> None:
    t0 = dt.datetime(2026, 11, 28, 12, 0, tzinfo=dt.UTC)
    seed = NseFiiDiiAdapter(http_client=_client(_ok_json_handler([])), clock=lambda: t0)
    record, _, _ = _run(seed.fetch_latest())
    assert record is None  # NSE answered "no session yet" and that is cached for 30 minutes

    def down(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("no route")

    later = NseFiiDiiAdapter(http_client=_client(down), clock=lambda: t0 + dt.timedelta(hours=2))
    with pytest.raises(FiiDiiProviderError):
        _run(later.fetch_latest())


def test_unreadable_history_is_never_overwritten() -> None:
    from showme.app_paths import state_path

    target = state_path(adapter_mod.HISTORY_FILE)
    target.mkdir()  # exists but cannot be read as a file
    with pytest.raises(OSError):
        record_session(_record(0), "t")
    assert target.is_dir()


def test_corrupt_history_is_moved_aside_and_a_new_history_starts() -> None:
    from showme.app_paths import state_path

    target = state_path(adapter_mod.HISTORY_FILE)
    target.write_text("{not json", encoding="utf-8")
    stored = record_session(_record(0), "t")
    assert [day["date"] for day in stored] == ["2026-11-01"]
    assert target.with_name("fiidii_daily.corrupt.json").read_text(encoding="utf-8") == "{not json"


def test_unwritable_history_still_serves_the_session_with_a_warning() -> None:
    from showme.app_paths import state_path

    state_path(adapter_mod.HISTORY_FILE).mkdir()
    result = _run_fn(FakeAdapter(_record(0)))
    assert result.data["status"] == "ok"
    assert result.data["as_of"] == "2026-11-01"
    assert result.data["history_sessions"] == 1
    assert any("could not be saved" in warning for warning in result.warnings)


# ------------------------------------------------------------- index overlay

import pandas as pd  # noqa: E402

from showme.engine.core.base_data_source import DataKind  # noqa: E402
from showme.engine.functions.equity import fiif as fiif_mod  # noqa: E402


class FakeIndexSource:
    """Stands in for the yfinance provider: returns a canned OHLCV frame, or raises."""

    def __init__(self, frame: Any = None, *, error: Exception | None = None) -> None:
        self.frame = frame
        self.error = error
        self.requests: list[Any] = []

    async def fetch(self, request: Any) -> Any:
        self.requests.append(request)
        if self.error is not None:
            raise self.error
        return self.frame


def _closes_frame(closes: dict[str, float | None]) -> pd.DataFrame:
    index = pd.DatetimeIndex([pd.Timestamp(day) for day in closes])
    return pd.DataFrame({"close": list(closes.values())}, index=index)


def _run_fn_with_index(adapter: Any, index_source: Any, **params: Any):
    fn = FIIFFunction()
    fn._fiidii_adapter = adapter  # type: ignore[attr-defined]
    fn.deps.yfinance = index_source
    return _run(fn.execute(None, **params))


def test_index_returns_are_close_to_close_and_never_zero_filled() -> None:
    closes = {"2026-11-01": 100.0, "2026-11-02": 101.0, "2026-11-03": 99.0}
    returns = fiif_mod.index_returns_for(["2026-11-01", "2026-11-02", "2026-11-03"], closes)
    assert returns["2026-11-01"] is None  # no prior close in the series
    assert returns["2026-11-02"] == pytest.approx(1.0)
    assert returns["2026-11-03"] == pytest.approx(-1.98)


def test_index_gaps_are_null_when_a_close_or_the_prior_close_is_missing() -> None:
    # 11-02 has no close, so 11-02 is a gap and 11-03 is measured against 11-01.
    closes = {"2026-11-01": 100.0, "2026-11-03": 99.0}
    returns = fiif_mod.index_returns_for(["2026-11-02", "2026-11-03", "2026-11-04"], closes)
    assert returns["2026-11-02"] is None
    assert returns["2026-11-03"] == pytest.approx(-1.0)
    assert returns["2026-11-04"] is None


def test_index_closes_drop_non_finite_and_non_positive_values() -> None:
    frame = _closes_frame({"2026-11-01": 100.0, "2026-11-02": None, "2026-11-03": 0.0})
    assert fiif_mod.index_closes(frame) == {"2026-11-01": 100.0}
    assert fiif_mod.index_closes(None) == {}
    assert fiif_mod.index_closes(pd.DataFrame()) == {}


def test_overlay_adds_index_return_per_row_and_states_the_source() -> None:
    frame = _closes_frame({"2026-11-01": 100.0, "2026-11-02": 102.0, "2026-11-03": 101.0})
    source = FakeIndexSource(frame)
    result = _run_fn_with_index(FakeAdapter(_record(0)), source)
    # Session 0 is 2026-11-01; the fake adapter only stores one day here.
    assert result.data["latest"]["index_return_pct"] is None
    assert result.data["index"]["status"] == "ok"
    assert result.data["index"]["symbol"] == "^NSEI"
    assert result.data["index"]["as_of"] == "2026-11-03"
    assert "yahoo:^NSEI" in result.sources
    request = source.requests[0]
    assert request.kind == DataKind.OHLCV
    assert request.instrument.symbol == "^NSEI"


def test_overlay_returns_appear_on_stored_sessions_with_a_prior_index_close() -> None:
    for day in range(3):
        record_session(_record(day, fii_net=str(10 * (day + 1))), "2026-11-01T18:00:00+00:00")
    frame = _closes_frame({"2026-11-01": 100.0, "2026-11-02": 102.0, "2026-11-03": 99.0})
    result = _run_fn_with_index(FakeAdapter(_record(3)), FakeIndexSource(frame))
    rows = {row["date"]: row["index_return_pct"] for row in result.data["history"]}
    assert rows["2026-11-01"] is None
    assert rows["2026-11-02"] == pytest.approx(2.0)
    assert rows["2026-11-03"] == pytest.approx(-2.94)
    # The flow values are untouched by the overlay.
    assert result.data["latest"]["fii_net"] == pytest.approx(100.0)


def test_failed_index_fetch_leaves_every_overlay_value_null_and_keeps_the_flows() -> None:
    result = _run_fn_with_index(
        FakeAdapter(_record(0)),
        FakeIndexSource(error=RuntimeError("yahoo down")),
    )
    assert result.data["status"] == "ok"
    assert result.data["latest"]["fii_net"] == pytest.approx(100.0)
    assert result.data["latest"]["index_return_pct"] is None
    assert result.data["index"]["status"] == "unavailable"
    assert "could not be fetched" in result.data["index"]["reason"]
    assert "yahoo:^NSEI" not in result.sources


def test_missing_index_provider_is_an_honest_empty_overlay_without_network() -> None:
    result = _run_fn_with_index(FakeAdapter(_record(0)), None)
    assert result.data["index"]["status"] == "unavailable"
    assert result.data["index"]["reason"] == "Index prices are not configured, so the index overlay is empty."
    assert result.data["latest"]["index_return_pct"] is None
    assert result.data["status"] == "ok"


def test_index_fetch_with_no_closes_reports_an_empty_overlay() -> None:
    result = _run_fn_with_index(FakeAdapter(_record(0)), FakeIndexSource(pd.DataFrame()))
    assert result.data["index"]["status"] == "unavailable"
    assert result.data["latest"]["index_return_pct"] is None


def test_index_period_covers_the_oldest_stored_session() -> None:
    stored = [{"date": "2026-01-02"}]
    assert fiif_mod._index_period(stored, dt.date(2026, 1, 20)) == "1mo"
    assert fiif_mod._index_period(stored, dt.date(2026, 6, 1)) == "6mo"
    assert fiif_mod._index_period(stored, dt.date(2028, 6, 1)) == "5y"
    assert fiif_mod._index_period(stored, dt.date(2035, 1, 1)) == "max"
