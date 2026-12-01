"""Sovereign data clients: 10-year yields (keyless), euro-area AAA benchmark and agency ratings.

* 10Y government yields: FRED mirrors of the OECD long-term interest rate
  series (``IRLTLT01<ISO2>M156N``), keyless ``fredgraph.csv`` through the shared
  helper. Monthly observations; the as-of date is the observation date.
* Euro-area AAA 10Y curve: ECB Data Portal SDMX CSV (keyless).
* Sovereign agency ratings: the English Wikipedia page "List of sovereign credit
  ratings", read as wikitext (CC BY-SA). The page revision id is returned so a
  panel can show which revision it parsed. Cells that cannot be read are gaps.

CDS is deliberately not implemented here: there is no free, licensable CDS
quote feed, so the sovereign function reports it as unavailable.
"""

from __future__ import annotations

import csv
import io
import re
from datetime import UTC, datetime
from typing import Any

import httpx

from showme.engine.data_sources.macro import govdata_adapter as gd
from showme.engine.functions._fred_csv import fetch_fred_csv_series

USER_AGENT = "showme-terminal/1.0"
TIMEOUT_S = 20.0
ECB_AAA_URL = "https://data-api.ecb.europa.eu/service/data/YC/B.U2.EUR.4F.G_N_A.SV_C_YM.SR_10Y"
WIKI_API = "https://en.wikipedia.org/w/api.php"
WIKI_PAGE = "List_of_sovereign_credit_ratings"
ECB_TTL_S = 6 * 3600
RATINGS_TTL_S = 7 * 24 * 3600

# iso3, iso2, display name, FRED OECD 10Y series, name aliases used by the ratings table.
COUNTRIES: tuple[tuple[str, str, str, str, tuple[str, ...]], ...] = (
    ("USA", "US", "United States", "IRLTLT01USM156N", ("united states", "united states of america", "usa", "us")),
    ("DEU", "DE", "Germany", "IRLTLT01DEM156N", ("germany",)),
    ("GBR", "GB", "United Kingdom", "IRLTLT01GBM156N", ("united kingdom", "uk")),
    ("FRA", "FR", "France", "IRLTLT01FRM156N", ("france",)),
    ("ITA", "IT", "Italy", "IRLTLT01ITM156N", ("italy",)),
    ("ESP", "ES", "Spain", "IRLTLT01ESM156N", ("spain",)),
    ("JPN", "JP", "Japan", "IRLTLT01JPM156N", ("japan",)),
    ("CAN", "CA", "Canada", "IRLTLT01CAM156N", ("canada",)),
    ("AUS", "AU", "Australia", "IRLTLT01AUM156N", ("australia",)),
    ("KOR", "KR", "South Korea", "IRLTLT01KRM156N", ("south korea", "korea", "republic of korea")),
    ("CHN", "CN", "China", "IRLTLT01CNM156N", ("china", "people's republic of china")),
    ("TUR", "TR", "Turkey", "IRLTLT01TRM156N", ("turkey", "türkiye", "turkiye")),
)

_AGENCIES: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("sp", ("s&p", "standard")),
    ("moodys", ("moody",)),
    ("fitch", ("fitch",)),
    ("dbrs", ("dbrs",)),
)
_SP_FITCH = re.compile(r"^(AAA|AA[+-]?|A[+-]?|BBB[+-]?|BB[+-]?|B[+-]?|CCC[+-]?|CC|C|SD|RD|D)$")
_MOODYS = re.compile(r"^(Aaa|Aa[123]|A[123]|Baa[123]|Ba[123]|B[123]|Caa[123]|Ca|C)$")


def country_by_iso3(iso3: str) -> tuple[str, str, str, str, tuple[str, ...]] | None:
    for row in COUNTRIES:
        if row[0] == iso3:
            return row
    return None


async def _get_json(url: str, params: dict[str, Any]) -> tuple[Any | None, str | None]:
    try:
        async with httpx.AsyncClient(timeout=TIMEOUT_S, headers={"User-Agent": USER_AGENT}, follow_redirects=True) as client:
            response = await client.get(url, params=params)
    except httpx.HTTPError as exc:
        return None, f"unreachable ({type(exc).__name__})"
    if response.status_code != 200:
        return None, f"HTTP {response.status_code}"
    try:
        return response.json(), None
    except ValueError:
        return None, "response was not JSON"


async def _get_text(url: str, params: dict[str, Any]) -> tuple[str | None, str | None]:
    try:
        async with httpx.AsyncClient(timeout=TIMEOUT_S, headers={"User-Agent": USER_AGENT}, follow_redirects=True) as client:
            response = await client.get(url, params=params)
    except httpx.HTTPError as exc:
        return None, f"unreachable ({type(exc).__name__})"
    if response.status_code != 200:
        return None, f"HTTP {response.status_code}"
    return response.text, None


async def fetch_fred_series(series_id: str, lookback_days: int) -> tuple[list[tuple[str, float]] | None, str | None]:
    """Ascending (ISO date, value) observations of one keyless FRED series."""
    frame = await fetch_fred_csv_series(series_id, lookback_days=lookback_days)
    if frame is None or frame.empty:
        return None, f"FRED has no observations for {series_id}"
    observations: list[tuple[str, float]] = []
    for index, value in zip(frame.index, frame["value"], strict=False):
        number = float(value)
        if number != number:  # NaN guard
            continue
        observations.append((index.date().isoformat(), number))
    if not observations:
        return None, f"FRED has no usable observations for {series_id}"
    return observations, None


def parse_ecb_csv(text: str) -> list[tuple[str, float]]:
    """ECB SDMX CSV (TIME_PERIOD, OBS_VALUE) to ascending observations; blanks skipped."""
    observations: list[tuple[str, float]] = []
    for row in csv.DictReader(io.StringIO(text)):
        period = (row.get("TIME_PERIOD") or "").strip()
        raw = (row.get("OBS_VALUE") or "").strip()
        if not period or not raw:
            continue
        try:
            observations.append((period[:10], float(raw)))
        except ValueError:
            continue
    observations.sort(key=lambda item: item[0])
    return observations


async def fetch_ecb_aaa_10y(last_n: int) -> tuple[list[tuple[str, float]] | None, str | None]:
    key = {"ecb_aaa_10y": last_n}
    cached = gd.cache_get(key, ECB_TTL_S)
    if cached:
        return [(str(d), float(v)) for d, v in cached], None
    text, error = await _get_text(ECB_AAA_URL, {"format": "csvdata", "lastNObservations": last_n})
    if error is not None or text is None:
        return None, f"ECB {error}"
    observations = parse_ecb_csv(text)
    if not observations:
        return None, "ECB answer had no observations"
    gd.cache_put(key, observations)
    return observations, None


async def fetch_ratings_page() -> tuple[dict[str, Any] | None, str | None]:
    """Wikitext and revision id of the sovereign ratings page (cached a week)."""
    key = {"wiki_ratings": WIKI_PAGE}
    cached = gd.cache_get(key, RATINGS_TTL_S)
    if isinstance(cached, dict) and cached.get("wikitext"):
        return cached, None
    payload, error = await _get_json(
        WIKI_API,
        {"action": "parse", "page": WIKI_PAGE, "prop": "wikitext|revid", "format": "json", "formatversion": "2"},
    )
    if error is not None:
        return None, f"Wikipedia {error}"
    parsed = payload.get("parse") if isinstance(payload, dict) else None
    wikitext = parsed.get("wikitext") if isinstance(parsed, dict) else None
    if not isinstance(wikitext, str) or not wikitext.strip():
        return None, "Wikipedia answer had no page text"
    page = {
        "title": WIKI_PAGE.replace("_", " "),
        "revid": parsed.get("revid") if isinstance(parsed.get("revid"), int) else None,
        "wikitext": wikitext,
        "retrieved": datetime.now(UTC).date().isoformat(),
    }
    gd.cache_put(key, page)
    return page, None


# ── wikitext table parsing ──────────────────────────────────────────────


def _plain(part: str) -> str:
    text = re.sub(r"<ref[^>]*/>", "", part)
    text = re.sub(r"<ref[^>]*>.*?</ref>", "", text, flags=re.S)
    text = re.sub(r"<!--.*?-->", "", text, flags=re.S)
    for _ in range(6):
        replaced = re.sub(r"\{\{[^{}]*\}\}", lambda m: m.group(0)[2:-2].split("|")[-1], text)
        if replaced == text:
            break
        text = replaced
    text = re.sub(r"\[\[(?:[^\]|]*\|)?([^\]]*)\]\]", r"\1", text)
    head = text.split("|", 1)
    if len(head) == 2 and "=" in head[0]:
        # 'style="..." | value' cell attributes: keep the value.
        text = head[1]
    text = re.sub(r"<[^>]+>", "", text)
    text = text.replace("&nbsp;", " ").replace("&ndash;", "–").replace("&amp;", "&")
    return re.sub(r"\s+", " ", text).strip()


def _row_texts(block: str) -> list[str]:
    texts: list[str] = []
    for line in block.splitlines():
        if line.startswith("!"):
            parts = re.split(r"!!|\|\|", line[1:])
        elif line.startswith("|") and not line.startswith(("|+", "|}", "|-")):
            parts = re.split(r"\|\|", line[1:])
        else:
            continue
        texts.extend(_plain(part) for part in parts)
    return texts


def _column_map(texts: list[str]) -> dict[str, int] | None:
    columns: dict[str, int] = {}
    for index, text in enumerate(texts):
        low = text.lower()
        if "country" not in columns and ("country" in low or "sovereign" in low):
            columns["country"] = index
            continue
        for key, keywords in _AGENCIES:
            if key not in columns and any(word in low for word in keywords):
                columns[key] = index
                break
    if "country" not in columns or not any(a in columns for a, _ in _AGENCIES):
        return None
    return columns


def _rating_token(text: str, agency: str) -> str | None:
    if not text or len(text) > 40:
        return None
    words = text.replace("−", "-").split()
    if not words:
        return None
    token = words[0].strip(",;")
    pattern = _MOODYS if agency == "moodys" else _SP_FITCH
    return token if pattern.match(token) else None


def parse_rating_table(wikitext: str) -> tuple[list[dict[str, Any]], str | None]:
    """Country rows with the agency ratings found in the first matching wikitable.

    A rating cell that does not match the agency's scale is returned as None
    (a dash), never guessed.
    """
    for chunk in re.split(r"^\{\|", wikitext, flags=re.M)[1:]:
        body = re.split(r"^\|\}", chunk, maxsplit=1, flags=re.M)[0]
        columns: dict[str, int] | None = None
        rows: list[dict[str, Any]] = []
        for block in re.split(r"^\|-", body, flags=re.M):
            texts = _row_texts(block)
            if not texts:
                continue
            if columns is None:
                columns = _column_map(texts)
                continue
            if len(texts) <= columns["country"]:
                continue
            name = texts[columns["country"]]
            rows.append({
                "country": name,
                "sp": _rating_token(texts[columns["sp"]], "sp") if "sp" in columns and columns["sp"] < len(texts) else None,
                "moodys": _rating_token(texts[columns["moodys"]], "moodys") if "moodys" in columns and columns["moodys"] < len(texts) else None,
                "fitch": _rating_token(texts[columns["fitch"]], "fitch") if "fitch" in columns and columns["fitch"] < len(texts) else None,
                "dbrs": _rating_token(texts[columns["dbrs"]], "dbrs") if "dbrs" in columns and columns["dbrs"] < len(texts) else None,
            })
        if columns is not None and rows:
            return rows, None
    return [], "no sovereign rating table with country and agency columns was found"


def match_country(name: str) -> str | None:
    """ISO3 for a ratings-table country name, or None when the name is not curated."""
    key = re.sub(r"^the\s+", "", name.strip().lower())
    for iso3, _iso2, _label, _series, aliases in COUNTRIES:
        if key in aliases:
            return iso3
    return None


__all__ = [
    "COUNTRIES",
    "country_by_iso3",
    "fetch_fred_series",
    "fetch_ecb_aaa_10y",
    "fetch_ratings_page",
    "parse_ecb_csv",
    "parse_rating_table",
    "match_country",
]
