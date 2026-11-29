"""SOVR sovereign curves: keyless parsers, the 1-year-forward implied move and honest states.

Fixtures under tests/fixtures/macro_w3 are recorded from the live endpoints (ECB SDMX CSV for
ten YC keys, MoF JGB CSV head and tail, Bank of Canada Valet JSON, Treasury daily par CSV head).
No test touches the network: the curve fetchers are replaced with fakes.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources.macro import govdata_adapter as gd
from showme.engine.data_sources.macro import sovereign_adapter as sov
from showme.engine.data_sources.macro import sovereign_curve_adapter as cv
from showme.engine.functions.macro import sovr as sovr_mod
from showme.engine.functions.macro._curve_math import IMPLIED_MATURITIES, implied_moves
from showme.engine.functions.macro.sovr import SOVRFunction

FIX = Path(__file__).parent / "fixtures" / "macro_w3"


@pytest.fixture(autouse=True)
def _isolated_cache(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(gd, "CACHE_DIR", tmp_path / "cache")


def _text(name: str) -> str:
    # The MoF JGB file is Shift_JIS (cp932) with a Japanese notice; everything else is ASCII or UTF-8.
    encoding = "cp932" if name.startswith("mof_") else "utf-8"
    return (FIX / name).read_bytes().decode(encoding, errors="replace")


def _forward(y1: float, y_m: float, y_far: float, m: int) -> float:
    """Independent restatement of the 1-year-forward formula, in percent."""
    return (((1 + y_far / 100) ** (m + 1)) / (1 + y1 / 100)) ** (1 / m) * 100 - 100


# ── parsers on recorded fixtures ───────────────────────────────────────


def test_ecb_multi_key_csv_is_split_by_tenor_and_sorted() -> None:
    curve = cv.parse_ecb_multi(_text("ecb_yc_multi.csv"))
    assert set(curve) >= {"3M", "1Y", "2Y", "10Y", "30Y"}
    assert "15Y" not in curve  # the ECB key set requested does not include 15Y
    one_year = curve["1Y"]
    assert [d for d, _ in one_year] == sorted(d for d, _ in one_year)
    assert one_year[-1][0] == "2026-11-26"
    assert one_year[-1][1] == pytest.approx(2.9669105619)


def test_jgb_csv_skips_the_title_notes_and_blank_cells() -> None:
    curve = cv.parse_jgb_csv(_text("mof_jgbcme_sample.csv"))
    assert curve["10Y"][-1] == ("2026-11-26", 2.704)
    assert curve["40Y"][-1] == ("2026-11-26", 4.049)
    assert all(d.count("-") == 2 for obs in curve.values() for d, _ in obs)


def test_jgb_blank_or_dash_cell_is_a_gap_not_zero() -> None:
    text = "Interest Rate (test),,\nDate,1Y,2Y\n2026/11/2,1.5,-\n2026/11/3,,2.1\n"
    curve = cv.parse_jgb_csv(text)
    assert curve["1Y"] == [("2026-11-02", 1.5)]
    assert curve["2Y"] == [("2026-11-03", 2.1)]


def test_boc_valet_reads_benchmark_series_and_skips_missing() -> None:
    payload = json.loads(_text("boc_bond_yields_benchmark.json"))
    curve = cv.parse_boc_valet(payload)
    assert set(curve) >= {"2Y", "10Y"}
    latest = max(payload["observations"], key=lambda o: o["d"])
    assert curve["10Y"][-1] == (latest["d"], float(latest["BD.CDN.10YR.DQ.YLD"]["v"]))
    assert "LONG" not in curve  # long-term average is not a tenor


def test_boc_missing_series_key_is_absent_not_zero() -> None:
    payload = {"observations": [{"d": "2026-11-24", "BD.CDN.2YR.DQ.YLD": {"v": "3.24"}}]}
    curve = cv.parse_boc_valet(payload)
    assert curve == {"2Y": [("2026-11-24", 3.24)]}


def test_us_par_csv_maps_columns_to_tenors_and_parses_dates() -> None:
    curve = cv.parse_us_par_csv(_text("ustreasury_2026_head.csv"))
    assert curve["1M"][-1] == ("2026-11-27", 4.27)
    assert curve["10Y"][-1] == ("2026-11-27", 4.94)
    assert "1.5 Month" not in " ".join(curve)


def test_latest_points_orders_by_maturity_with_per_point_dates() -> None:
    curve = {"10Y": [("2026-11-26", 4.0)], "2Y": [("2026-11-25", 3.5), ("2026-11-26", 3.6)]}
    points = cv.latest_points(curve)
    assert [p["tenor"] for p in points] == ["2Y", "10Y"]
    assert points[0] == {"tenor": "2Y", "years": 2.0, "yield_pct": 3.6, "as_of": "2026-11-26"}


# ── implied move math ─────────────────────────────────────────────────


def _points(pairs: list[tuple[str, float, float]]) -> list[dict[str, Any]]:
    return [{"tenor": t, "years": y, "yield_pct": v, "as_of": "2026-11-26"} for t, y, v in pairs]


def test_implied_move_uses_published_tenors_when_all_are_present() -> None:
    points = _points([("1Y", 1.0, 4.0), ("2Y", 2.0, 4.2), ("3Y", 3.0, 4.4), ("5Y", 5.0, 4.8), ("6Y", 6.0, 5.0),
                      ("7Y", 7.0, 5.2), ("8Y", 8.0, 5.4), ("10Y", 10.0, 5.8), ("11Y", 11.0, 6.0)])
    rows = {r["maturity"]: r for r in implied_moves(points)}
    two = rows["2Y"]
    expected_fwd = _forward(4.0, 4.2, 4.4, 2)
    assert two["forward_1y_pct"] == pytest.approx(round(expected_fwd, 4))
    assert two["implied_move_bp"] == pytest.approx(round((expected_fwd - 4.2) * 100, 1))
    assert two["method"] == "published tenors"
    assert rows["5Y"]["method"] == "published tenors"
    assert rows["5Y"]["implied_move_bp"] == pytest.approx(round((_forward(4.0, 4.8, 5.0, 5) - 4.8) * 100, 1))


def test_implied_move_rising_curve_implies_a_positive_move() -> None:
    points = _points([("1Y", 1.0, 3.0), ("2Y", 2.0, 3.5), ("3Y", 3.0, 4.0)])
    two = {r["maturity"]: r for r in implied_moves(points)}["2Y"]
    assert two["implied_move_bp"] > 0


def test_implied_move_flat_curve_is_zero_within_rounding() -> None:
    points = _points([("1Y", 1.0, 4.0), ("2Y", 2.0, 4.0), ("3Y", 3.0, 4.0)])
    two = {r["maturity"]: r for r in implied_moves(points)}["2Y"]
    assert two["implied_move_bp"] == pytest.approx(0.0, abs=0.01)


def test_interpolated_tenor_is_labelled_as_interpolated() -> None:
    # 3Y is not published here, so the 3Y point is interpolated between 2Y and 5Y.
    points = _points([("1Y", 1.0, 4.0), ("2Y", 2.0, 4.2), ("5Y", 5.0, 4.8), ("6Y", 6.0, 5.0)])
    rows = {r["maturity"]: r for r in implied_moves(points)}
    assert rows["2Y"]["method"] == "linear interpolation between published tenors"
    assert rows["2Y"]["implied_move_bp"] is not None


def test_curve_without_one_year_point_is_a_gap_with_reason() -> None:
    points = _points([("2Y", 2.0, 4.2), ("3Y", 3.0, 4.4)])
    rows = implied_moves(points)
    assert all(r["implied_move_bp"] is None for r in rows)
    assert all("does not span 1Y" in r["gap_reason"] for r in rows)
    assert {r["maturity"] for r in rows} == {f"{m}Y" for m in IMPLIED_MATURITIES}


def test_curve_too_short_for_the_forward_is_a_gap_not_zero() -> None:
    points = _points([("1Y", 1.0, 4.0), ("2Y", 2.0, 4.2)])
    two = {r["maturity"]: r for r in implied_moves(points)}["2Y"]
    assert two["implied_move_bp"] is None
    assert two["forward_1y_pct"] is None


# ── fetchers: honest failure states, cache, no network ─────────────────


def test_fetch_failure_is_reported_as_a_reason_and_not_cached(monkeypatch: pytest.MonkeyPatch) -> None:
    async def down(url: str, params: Any = None, **_kwargs: Any) -> tuple[None, str]:
        return None, "unreachable (ConnectError)"

    monkeypatch.setattr(cv, "_get_text", down)
    curve, error = asyncio.run(cv.fetch_jgb_curve())
    assert curve is None
    assert error == "MoF unreachable (ConnectError)"
    assert gd.cache_get({"sovereign_curve": "mof_jgb"}, cv.CURVE_TTL_S) is None


def test_successful_fetch_is_cached_for_the_next_call(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[str] = []

    async def fake(url: str, params: Any = None, **_kwargs: Any) -> tuple[str, None]:
        calls.append(url)
        return _text("ecb_yc_multi.csv"), None

    monkeypatch.setattr(cv, "_get_text", fake)
    first, _ = asyncio.run(cv.fetch_ecb_aaa_curve())
    second, _ = asyncio.run(cv.fetch_ecb_aaa_curve())
    assert first and second
    assert len(calls) == 1
    assert "1Y" in second


def test_ecb_request_asks_for_all_tenor_keys_in_one_call(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[str] = []

    async def fake(url: str, params: Any = None, **_kwargs: Any) -> tuple[str, None]:
        seen.append(url)
        return _text("ecb_yc_multi.csv"), None

    monkeypatch.setattr(cv, "_get_text", fake)
    asyncio.run(cv.fetch_ecb_aaa_curve())
    assert len(seen) == 1
    assert "SR_3M+SR_6M+SR_1Y" in seen[0]
    assert seen[0].endswith("SR_30Y")


def test_us_curve_reads_the_direct_treasury_csv(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[str] = []

    async def fake(url: str, params: Any = None, **_kwargs: Any) -> tuple[str, None]:
        seen.append(url)
        return _text("ustreasury_2026_head.csv"), None

    monkeypatch.setattr(cv, "_get_text", fake)
    curve, error = asyncio.run(cv.fetch_us_curve())
    assert error is None
    assert curve is not None
    assert curve["2Y"][-1] == ("2026-11-27", 4.69)
    assert len(seen) == 1
    assert seen[0].endswith("/all")


def test_us_curve_falls_back_to_last_year_when_this_year_file_is_missing(monkeypatch: pytest.MonkeyPatch) -> None:
    seen: list[str] = []

    async def fake(url: str, params: Any = None, **_kwargs: Any) -> tuple[None, str] | tuple[str, None]:
        seen.append(url)
        if len(seen) == 1:
            return None, "HTTP 404"
        return _text("ustreasury_2026_head.csv"), None

    monkeypatch.setattr(cv, "_get_text", fake)
    curve, error = asyncio.run(cv.fetch_us_curve())
    assert error is None and curve is not None
    assert len(seen) == 2


def test_us_http_error_is_a_reason_not_a_curve(monkeypatch: pytest.MonkeyPatch) -> None:
    async def down(url: str, params: Any = None, **_kwargs: Any) -> tuple[None, str]:
        return None, "HTTP 503"

    monkeypatch.setattr(cv, "_get_text", down)
    curve, error = asyncio.run(cv.fetch_us_curve())
    assert curve is None
    assert error == "Treasury HTTP 503"


# ── SOVR integration ──────────────────────────────────────────────────


def _fake_yields(monkeypatch: pytest.MonkeyPatch) -> None:
    async def fred(series_id: str, lookback_days: int) -> tuple[None, str]:
        return None, "offline test"

    async def ecb(last_n: int) -> tuple[None, str]:
        return None, "offline test"

    async def ratings() -> tuple[None, str]:
        return None, "offline test"

    monkeypatch.setattr(sov, "fetch_fred_series", fred)
    monkeypatch.setattr(sov, "fetch_ecb_aaa_10y", ecb)
    monkeypatch.setattr(sov, "fetch_ratings_page", ratings)


def _curve_fakes(monkeypatch: pytest.MonkeyPatch, *, fail: set[str] | None = None) -> None:
    fail = fail or set()
    recorded = {
        "us_treasury_par": cv.parse_us_par_csv(_text("ustreasury_2026_head.csv")),
        "ecb_aaa": cv.parse_ecb_multi(_text("ecb_yc_multi.csv")),
        "mof_jgb": cv.parse_jgb_csv(_text("mof_jgbcme_sample.csv")),
        "boc_benchmark": cv.parse_boc_valet(json.loads(_text("boc_bond_yields_benchmark.json"))),
    }

    def make(name: str) -> Any:
        async def fetch() -> tuple[Any, str | None]:
            if name in fail:
                return None, "HTTP 503"
            return recorded[name], None

        return fetch

    monkeypatch.setattr(cv, "fetch_us_curve", make("us_treasury_par"))
    monkeypatch.setattr(cv, "fetch_ecb_aaa_curve", make("ecb_aaa"))
    monkeypatch.setattr(cv, "fetch_jgb_curve", make("mof_jgb"))
    monkeypatch.setattr(cv, "fetch_boc_curve", make("boc_benchmark"))


def test_sovr_payload_carries_curves_for_each_source_with_points(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_yields(monkeypatch)
    _curve_fakes(monkeypatch)
    data = asyncio.run(SOVRFunction().execute(countries="USA,GBR")).data
    curves = data["curves"]
    assert curves["status"] == "ok"
    by_id = {c["id"]: c for c in curves["countries"]}
    assert set(by_id) == {"USA", "EA-AAA", "JPN", "CAN"}
    assert all(c["points"] for c in by_id.values())
    assert by_id["JPN"]["source"] == "Ministry of Finance JGB yields"
    assert [t["years"] for t in curves["tenors"]] == sorted(t["years"] for t in curves["tenors"])
    assert {r["maturity"] for r in by_id["USA"]["implied"]} == {f"{m}Y" for m in IMPLIED_MATURITIES}
    assert "Modeled" in curves["method"]


def test_sovr_gbr_is_listed_as_not_covered_with_the_reason(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_yields(monkeypatch)
    _curve_fakes(monkeypatch)
    data = asyncio.run(SOVRFunction().execute(countries="GBR,DEU")).data
    not_covered = {row["iso3"]: row for row in data["curves"]["not_covered"]}
    assert set(not_covered) == {"GBR", "DEU"}
    assert "workbook archive" in not_covered["GBR"]["reason"]
    assert "No keyless official curve source" in not_covered["DEU"]["reason"]


def test_one_failed_curve_source_is_partial_with_its_reason(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_yields(monkeypatch)
    _curve_fakes(monkeypatch, fail={"mof_jgb"})
    curves = asyncio.run(SOVRFunction().execute()).data["curves"]
    assert curves["status"] == "partial"
    jpn = next(c for c in curves["countries"] if c["id"] == "JPN")
    assert jpn["points"] == []
    assert jpn["implied"] == []
    assert jpn["gap_reason"] == "HTTP 503"
    assert jpn["as_of"] is None


def test_all_curve_sources_down_is_unavailable_not_zero(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_yields(monkeypatch)
    _curve_fakes(monkeypatch, fail={"us_treasury_par", "ecb_aaa", "mof_jgb", "boc_benchmark"})
    data = asyncio.run(SOVRFunction().execute()).data
    curves = data["curves"]
    assert curves["status"] == "provider_unavailable"
    assert curves["as_of"] is None
    assert "No curve source answered" in curves["reason"]
    assert all(c["points"] == [] for c in curves["countries"])


def test_live_off_marks_curves_not_requested(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_yields(monkeypatch)
    _curve_fakes(monkeypatch)
    data = asyncio.run(SOVRFunction().execute(live=False)).data
    assert data["curves"]["status"] == "not_requested"
    assert data["curves"]["countries"] == []


def test_curve_sources_are_listed_in_the_result_sources(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_yields(monkeypatch)
    _curve_fakes(monkeypatch)
    result = asyncio.run(SOVRFunction().execute())
    assert {"us_treasury_par", "ecb_aaa", "mof_jgb", "boc_benchmark"} <= set(result.sources)


def test_sovr_is_still_registered_after_the_curve_extension() -> None:
    assert FunctionRegistry.get("SOVR") is not None
    assert sovr_mod.CURVE_SOURCES.keys() == {"USA", "EA-AAA", "JPN", "CAN"}


def test_late_curve_while_yields_are_ready_asks_again(monkeypatch: pytest.MonkeyPatch) -> None:
    async def fred(series_id: str, lookback_days: int) -> tuple[list[tuple[str, float]], None]:
        return [("2026-10-01", 4.0)], None

    async def ecb_yields(last_n: int) -> tuple[None, str]:
        return None, "offline test"

    async def ratings() -> tuple[None, str]:
        return None, "offline test"

    monkeypatch.setattr(sov, "fetch_fred_series", fred)
    monkeypatch.setattr(sov, "fetch_ecb_aaa_10y", ecb_yields)
    monkeypatch.setattr(sov, "fetch_ratings_page", ratings)
    _curve_fakes(monkeypatch)

    async def slow_us() -> tuple[None, str]:
        await asyncio.sleep(3)
        return None, "never reached"

    monkeypatch.setattr(cv, "fetch_us_curve", slow_us)
    monkeypatch.setattr(sovr_mod, "SOURCE_BUDGET_S", 0.2)
    data = asyncio.run(SOVRFunction().execute(countries="DEU")).data
    assert data["status"] == "ok"
    assert data["curves"]["status"] == "partial"
    assert data["retry_after_s"] == sovr_mod.RETRY_AFTER_S
    us = next(c for c in data["curves"]["countries"] if c["id"] == "USA")
    assert us["points"] == []
    assert "still loading" in us["gap_reason"]


def test_all_curves_answered_has_no_retry_hint(monkeypatch: pytest.MonkeyPatch) -> None:
    _fake_yields(monkeypatch)
    _curve_fakes(monkeypatch)
    data = asyncio.run(SOVRFunction().execute()).data
    assert data["retry_after_s"] is None
