"""Sovereign yield curves from keyless official sources, several tenors per country.

* United States: the U.S. Treasury daily par yield curve (one CSV per year),
  1 month to 30 years.
* Euro area AAA: ECB Data Portal SDMX CSV, the AAA government spot curve
  (Svensson), 3 months to 30 years, one multi-key request.
* Japan: Ministry of Finance JGB yield CSV (``jgbcme.csv``), 1 to 40 years.
* Canada: Bank of Canada Valet API, benchmark bond yields (2, 3, 5, 7, 10 years).

The United Kingdom's nominal curve is published as a workbook archive; its
tenor mapping is not wired here, so the UK is reported as a gap rather than
guessed. Every parser keeps only parseable observations: a blank, dash or
non-numeric cell is skipped, never read as zero.
"""

from __future__ import annotations

import csv
import io
import json
import re
from datetime import UTC, datetime
from typing import Any

import httpx

from showme.engine.data_sources.macro import govdata_adapter as gd

USER_AGENT = "showme-terminal/1.0"
TIMEOUT_S = 20.0
CURVE_TTL_S = 6 * 3600

ECB_CURVE_BASE = "https://data-api.ecb.europa.eu/service/data/YC/B.U2.EUR.4F.G_N_A.SV_C_YM."
JGB_URL = "https://www.mof.go.jp/english/policy/jgbs/reference/interest_rate/jgbcme.csv"
BOC_URL = "https://www.bankofcanada.ca/valet/observations/group/bond_yields_benchmark/json"
US_PAR_BASE = "https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv"

# Tenor label -> years. Labels are what the UI shows; years place each point on the curve.
TENOR_YEARS: dict[str, float] = {
    "1M": 1 / 12, "2M": 2 / 12, "3M": 0.25, "4M": 4 / 12, "6M": 0.5,
    "1Y": 1.0, "2Y": 2.0, "3Y": 3.0, "4Y": 4.0, "5Y": 5.0, "6Y": 6.0, "7Y": 7.0,
    "8Y": 8.0, "9Y": 9.0, "10Y": 10.0, "15Y": 15.0, "20Y": 20.0, "25Y": 25.0,
    "30Y": 30.0, "40Y": 40.0,
}

# ECB KEY suffix (SR_<tenor>) -> tenor label.
_ECB_TENORS: dict[str, str] = {
    "SR_3M": "3M", "SR_6M": "6M", "SR_1Y": "1Y", "SR_2Y": "2Y", "SR_3Y": "3Y", "SR_5Y": "5Y",
    "SR_7Y": "7Y", "SR_10Y": "10Y", "SR_20Y": "20Y", "SR_30Y": "30Y",
}
_BOC_SERIES: dict[str, str] = {
    "BD.CDN.2YR.DQ.YLD": "2Y",
    "BD.CDN.3YR.DQ.YLD": "3Y",
    "BD.CDN.5YR.DQ.YLD": "5Y",
    "BD.CDN.7YR.DQ.YLD": "7Y",
    "BD.CDN.10YR.DQ.YLD": "10Y",
}
# Treasury CSV column -> tenor label.
_US_COLUMNS: dict[str, str] = {
    "1 Mo": "1M", "2 Mo": "2M", "3 Mo": "3M", "4 Mo": "4M", "6 Mo": "6M", "1 Yr": "1Y",
    "2 Yr": "2Y", "3 Yr": "3Y", "5 Yr": "5Y", "7 Yr": "7Y", "10 Yr": "10Y", "20 Yr": "20Y", "30 Yr": "30Y",
}
_JGB_DATE = re.compile(r"^\d{4}/\d{1,2}/\d{1,2}$")

# A curve as parsed: tenor label -> ascending [(ISO date, yield in percent)].
CurveObs = dict[str, list[tuple[str, float]]]


def _number(raw: Any) -> float | None:
    """A finite float, or None for blanks, dashes and text (never zero)."""
    if raw is None:
        return None
    text = str(raw).strip().replace(",", "")
    if text in ("", "-", "--", "ND", "N/A", "NaN", "nan"):
        return None
    try:
        value = float(text)
    except ValueError:
        return None
    return value if value == value and abs(value) != float("inf") else None


def _sorted(series: dict[str, list[tuple[str, float]]]) -> CurveObs:
    return {tenor: sorted(obs) for tenor, obs in series.items() if obs}


def parse_ecb_multi(text: str) -> CurveObs:
    """ECB SDMX CSV for several YC keys: each row's KEY ends in ``SR_<tenor>``."""
    series: dict[str, list[tuple[str, float]]] = {}
    for row in csv.DictReader(io.StringIO(text)):
        tenor = _ECB_TENORS.get((row.get("KEY") or "").strip().rsplit(".", 1)[-1])
        period = (row.get("TIME_PERIOD") or "").strip()[:10]
        value = _number(row.get("OBS_VALUE"))
        if tenor is None or not period or value is None:
            continue
        series.setdefault(tenor, []).append((period, value))
    return _sorted(series)


def parse_jgb_csv(text: str) -> CurveObs:
    """MoF JGB CSV: a title line, then a ``Date,1Y,2Y,...`` header; trailing notes are ignored."""
    lines = text.splitlines()
    header_index = next((i for i, line in enumerate(lines) if line.startswith("Date,")), None)
    if header_index is None:
        return {}
    header = next(csv.reader([lines[header_index]]))
    series: dict[str, list[tuple[str, float]]] = {}
    for cells in csv.reader(lines[header_index + 1 :]):
        if not cells or not _JGB_DATE.match(cells[0].strip()):
            continue
        year, month, day = (int(part) for part in cells[0].strip().split("/"))
        iso = f"{year:04d}-{month:02d}-{day:02d}"
        for column, cell in zip(header[1:], cells[1:], strict=False):
            tenor = column.strip()
            if tenor not in TENOR_YEARS:
                continue
            value = _number(cell)
            if value is not None:
                series.setdefault(tenor, []).append((iso, value))
    return _sorted(series)


def parse_boc_valet(payload: Any) -> CurveObs:
    """Bank of Canada Valet group answer: one observation per date with the benchmark series keys."""
    series: dict[str, list[tuple[str, float]]] = {}
    observations = payload.get("observations") if isinstance(payload, dict) else None
    for obs in observations or []:
        if not isinstance(obs, dict) or not obs.get("d"):
            continue
        for key, tenor in _BOC_SERIES.items():
            cell = obs.get(key)
            value = _number(cell.get("v")) if isinstance(cell, dict) else None
            if value is not None:
                series.setdefault(tenor, []).append((str(obs["d"])[:10], value))
    return _sorted(series)


def parse_us_par_csv(text: str) -> CurveObs:
    """Treasury daily par curve CSV (dates are MM/DD/YYYY; extra columns are ignored)."""
    series: dict[str, list[tuple[str, float]]] = {}
    for row in csv.DictReader(io.StringIO(text)):
        try:
            iso = datetime.strptime((row.get("Date") or "").strip(), "%m/%d/%Y").date().isoformat()
        except ValueError:
            continue
        for column, tenor in _US_COLUMNS.items():
            value = _number(row.get(column))
            if value is not None:
                series.setdefault(tenor, []).append((iso, value))
    return _sorted(series)


def latest_points(curve: CurveObs) -> list[dict[str, Any]]:
    """The most recent observation per tenor, ordered by maturity."""
    points = []
    for tenor, obs in curve.items():
        if not obs or tenor not in TENOR_YEARS:
            continue
        day, value = obs[-1]
        points.append({"tenor": tenor, "years": TENOR_YEARS[tenor], "yield_pct": round(value, 4), "as_of": day})
    return sorted(points, key=lambda p: p["years"])


async def _get_text(
    url: str, params: dict[str, Any] | None = None, *, encoding: str | None = None
) -> tuple[str | None, str | None]:
    """GET a text body. encoding overrides the header charset (the MoF file is Shift_JIS)."""
    try:
        async with httpx.AsyncClient(timeout=TIMEOUT_S, headers={"User-Agent": USER_AGENT}, follow_redirects=True) as client:
            response = await client.get(url, params=params)
    except httpx.HTTPError as exc:
        return None, f"unreachable ({type(exc).__name__})"
    if response.status_code != 200:
        return None, f"HTTP {response.status_code}"
    if encoding:
        return response.content.decode(encoding, errors="replace"), None
    return response.text, None


async def _cached_curve(name: str, load: Any) -> tuple[CurveObs | None, str | None]:
    key = {"sovereign_curve": name}
    cached = gd.cache_get(key, CURVE_TTL_S)
    if isinstance(cached, dict) and cached:
        return {t: [(str(d), float(v)) for d, v in obs] for t, obs in cached.items()}, None
    try:
        curve, error = await load()
    except Exception as exc:  # noqa: BLE001 - one curve must not break the others
        return None, type(exc).__name__
    if error is not None or not curve:
        return None, error or "no observations"
    gd.cache_put(key, curve)
    return curve, None


async def fetch_ecb_aaa_curve(start: str | None = None) -> tuple[CurveObs | None, str | None]:
    """Latest five observations per tenor, or every observation from ``start`` (YYYY-MM-DD) for history."""

    async def load() -> tuple[CurveObs | None, str | None]:
        params: dict[str, Any] = {"format": "csvdata"}
        if start:
            params["startPeriod"] = start
        else:
            params["lastNObservations"] = 5
        text, error = await _get_text(ECB_CURVE_BASE + "+".join(_ECB_TENORS), params)
        if text is None:
            return None, f"ECB {error}"
        return parse_ecb_multi(text), None

    return await _cached_curve(f"ecb_aaa:{start}" if start else "ecb_aaa", load)


async def fetch_jgb_curve() -> tuple[CurveObs | None, str | None]:
    async def load() -> tuple[CurveObs | None, str | None]:
        text, error = await _get_text(JGB_URL, encoding="cp932")
        if text is None:
            return None, f"MoF {error}"
        return parse_jgb_csv(text), None

    return await _cached_curve("mof_jgb", load)


async def fetch_boc_curve(start: str | None = None) -> tuple[CurveObs | None, str | None]:
    """Latest ten observations, or every observation from ``start`` (YYYY-MM-DD) for history."""

    async def load() -> tuple[CurveObs | None, str | None]:
        params: dict[str, Any] = {"start_date": start} if start else {"recent": 10}
        text, error = await _get_text(BOC_URL, params)
        if text is None:
            return None, f"Bank of Canada {error}"
        try:
            payload = json.loads(text)
        except ValueError:
            return None, "Bank of Canada answer was not JSON"
        return parse_boc_valet(payload), None

    return await _cached_curve(f"boc_benchmark:{start}" if start else "boc_benchmark", load)


async def fetch_us_curve() -> tuple[CurveObs | None, str | None]:
    """Treasury par curve: one direct CSV request for the current year (last year in early January).

    The Treasury file is slow on this origin (about 19 s), so it is read with the module timeout and its
    answer is cached; the adapter's 10 s client timeout would fail every time.
    """

    async def load() -> tuple[CurveObs | None, str | None]:
        year = datetime.now(UTC).year
        for candidate in (year, year - 1):
            text, error = await _get_text(
                f"{US_PAR_BASE}/{candidate}/all",
                {"type": "daily_treasury_yield_curve", "field_tdr_date_value": "all"},
            )
            if text is not None:
                curve = parse_us_par_csv(text)
                return (curve, None) if curve else (None, "Treasury answer had no rows")
            if error != "HTTP 404":
                return None, f"Treasury {error}"
        return None, "Treasury has no curve file for this year or last year"

    return await _cached_curve("us_treasury_par", load)