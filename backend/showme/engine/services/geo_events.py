"""GEO - geopolitical event map: pure normalisation, filtering and aggregation.

Three upstreams feed the map; this module never talks to the network:

* ``world`` rows: GDELT DOC headlines normalised by ``world_events.world_rows`` (country-tagged,
  no coordinates). They are country-level evidence, shown as country shading and centroid
  markers, flagged ``precision: "country"``.
* ``location`` rows: GDELT GEO 2.0 PointData features (geocoded places with a document count),
  flagged ``precision: "point"``.
* ``acled`` rows: ACLED coded events with coordinates, only when the user supplies a key.

Nothing here invents a coordinate, a count or a date. Missing values stay ``None``.
"""

from __future__ import annotations

import hashlib
import math
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from typing import Any, Iterable

from showme.engine.services import world_events as we

WINDOWS: dict[str, dict[str, Any]] = {
    "24h": {"delta": timedelta(hours=24), "bucket": "hour", "gdelt_timespan": "1d"},
    "7d": {"delta": timedelta(days=7), "bucket": "day", "gdelt_timespan": "7d"},
    "30d": {"delta": timedelta(days=30), "bucket": "day", "gdelt_timespan": "30d"},
}
DEFAULT_WINDOW = "7d"

CATEGORIES: tuple[str, ...] = ("all", "conflict", "diplomacy", "economy", "regulation", "security", "crypto", "other")
CATEGORY_LABELS: dict[str, str] = {
    "conflict": "Conflict",
    "diplomacy": "Diplomacy",
    "economy": "Economy",
    "regulation": "Regulation",
    "security": "Security",
    "crypto": "Crypto",
    "other": "Other",
    "location": "Location",
}


def window_start(window: str, now: datetime) -> datetime:
    return now - WINDOWS[window]["delta"]


# GDELT query fragments per category. "all" and "other" use the world-events stream.
CATEGORY_TERMS: dict[str, str] = {
    "conflict": "(war OR conflict OR ceasefire OR invasion OR missile OR airstrike OR shelling OR offensive OR coup)",
    "diplomacy": "(summit OR treaty OR election OR protest OR diplomacy OR negotiations)",
    "economy": "(inflation OR CPI OR \"rate decision\" OR FOMC OR GDP OR tariffs)",
    "regulation": "(regulation OR regulator OR sanctions OR lawsuit OR ban)",
    "security": "(hack OR cyberattack OR breach OR ransomware OR terrorism)",
    "crypto": "(bitcoin OR ethereum OR crypto OR stablecoin)",
}


def geo_query(keyword: str = "", category: str = "all", *, english: bool = True) -> str:
    """GDELT query for the map: the category terms (or the world stream) plus an optional keyword.

    ``english`` adds the language filter the DOC API needs; the GEO API takes the plain terms.
    """
    base = CATEGORY_TERMS.get(category) or we._WORLD_QUERY
    extra = str(keyword or "").strip().replace('"', "")
    query = f'{base} "{extra}"' if extra else base
    return f"{query} sourcelang:english" if english else query


def category_for_row(row: dict[str, Any]) -> str:
    """Derive a map category from a world-events row. Deterministic, keyword based."""
    details = row.get("details") or {}
    event_type = str(details.get("event_type") or "")
    asset_tags = details.get("asset_tags") or []
    if row.get("spot"):
        return "conflict"
    if "BTC" in asset_tags or "ETH" in asset_tags or "crypto" in event_type:
        return "crypto"
    if event_type == "geopolitics":
        return "diplomacy"
    if event_type == "inflation_print":
        return "economy"
    if event_type == "regulation":
        return "regulation"
    if event_type == "hack":
        return "security"
    return "other"


_NAME_TO_ISO: dict[str, str] = {}


def resolve_iso(raw: Any) -> str:
    """ISO2 code or country name to an ISO2 code; empty string when unknown (never guessed)."""
    text = str(raw or "").strip()
    if not text:
        return ""
    code = we.canonical_iso(text)
    if code:
        return code
    if not _NAME_TO_ISO:
        for code_key, name in we.ISO_NAMES.items():
            _NAME_TO_ISO[str(name).strip().casefold()] = code_key
    return _NAME_TO_ISO.get(text.casefold(), "")


def _finite(value: Any) -> float | None:
    try:
        x = float(value)
    except (TypeError, ValueError):
        return None
    return x if math.isfinite(x) else None


def _valid_latlon(lat: float | None, lon: float | None) -> bool:
    return lat is not None and lon is not None and -90 <= lat <= 90 and -180 <= lon <= 180


def _stable_id(*parts: Any) -> str:
    raw = "|".join(str(p) for p in parts)
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()[:16]


def parse_geo_points(payload: Any) -> list[dict[str, Any]]:
    """GDELT GEO GeoJSON to location rows. Features without a valid lat/lon pair are dropped."""
    if not isinstance(payload, dict):
        return []
    out: list[dict[str, Any]] = []
    for feature in payload.get("features") or []:
        if not isinstance(feature, dict):
            continue
        geometry = feature.get("geometry")
        coords = geometry.get("coordinates") if isinstance(geometry, dict) else None
        if not isinstance(coords, (list, tuple)) or len(coords) < 2:
            continue
        lon, lat = _finite(coords[0]), _finite(coords[1])
        if not _valid_latlon(lat, lon):
            continue
        props = feature.get("properties") or {}
        name = str(props.get("name") or "").strip() or None
        count = _finite(props.get("count"))
        url = str(props.get("url") or "").strip() or None
        out.append({
            "id": "loc:" + _stable_id(lat, lon, name),
            "kind": "location",
            "title": name or "Unnamed location",
            "name": name,
            "summary": None,
            "lat": round(lat, 4),
            "lon": round(lon, 4),
            "count": int(count) if count is not None and count >= 0 else None,
            "url": url,
            "precision": "point",
            "countries": [],
            "country_names": [],
            "when_utc": None,
            "category": "location",
            "details": {"url": url, "publisher": None},
            "spot": False,
        })
    return out


def parse_acled(payload: Any) -> list[dict[str, Any]]:
    """ACLED read response to geocoded conflict event rows. Rows without coordinates are dropped."""
    if not isinstance(payload, dict) or not isinstance(payload.get("data"), list):
        return []
    out: list[dict[str, Any]] = []
    for item in payload["data"]:
        if not isinstance(item, dict):
            continue
        lat, lon = _finite(item.get("latitude")), _finite(item.get("longitude"))
        if not _valid_latlon(lat, lon):
            continue
        country_name = str(item.get("country") or "").strip()
        iso = resolve_iso(country_name)
        when = we.parse_when_utc(item.get("event_date"))
        fatalities = _finite(item.get("fatalities"))
        event_id = str(item.get("event_id_cnty") or "").strip()
        out.append({
            "id": "acled:" + (event_id or _stable_id(lat, lon, item.get("event_date"))),
            "kind": "acled",
            "title": str(item.get("event_type") or "Conflict event").strip(),
            "summary": str(item.get("notes") or "").strip() or None,
            "countries": [iso] if iso else [],
            "country_names": [country_name] if country_name else [],
            "when_utc": when.isoformat() if when else None,
            "undated": when is None,
            "lat": round(lat, 4),
            "lon": round(lon, 4),
            "precision": "point",
            "category": "conflict",
            "impact": None,
            "fatalities": int(fatalities) if fatalities is not None else None,
            "details": {"url": None, "publisher": str(item.get("source") or "").strip() or None},
            "spot": True,
        })
    return out


def normalize_world_rows(rows: Iterable[dict[str, Any]]) -> list[dict[str, Any]]:
    """Add the map fields (category, precision, coordinate placeholders) to world-events rows."""
    out: list[dict[str, Any]] = []
    for row in rows:
        item = dict(row)
        item["kind"] = "world"
        item["category"] = category_for_row(row)
        item["precision"] = "country" if row.get("countries") else "none"
        item["lat"] = None
        item["lon"] = None
        item.setdefault("country_names", [])
        out.append(item)
    return out


def is_geocoded(row: dict[str, Any]) -> bool:
    return row.get("lat") is not None and row.get("lon") is not None


def filter_events(
    rows: Iterable[dict[str, Any]],
    *,
    category: str = "all",
    country: str = "",
    city: str = "",
    keyword: str = "",
    window_from: datetime | None = None,
) -> list[dict[str, Any]]:
    """Apply the submitted filters. ``country`` is an ISO2 code or a country name."""
    iso = resolve_iso(country)
    city_q = str(city or "").strip().lower()
    kw = str(keyword or "").strip().lower()
    out: list[dict[str, Any]] = []
    for row in rows:
        if category not in ("", "all") and row.get("category") != category:
            continue
        if iso and iso not in (row.get("countries") or []):
            continue
        text = " ".join([
            str(row.get("title") or ""),
            str(row.get("summary") or ""),
            str(row.get("name") or ""),
            " ".join(str(n) for n in (row.get("country_names") or [])),
        ]).lower()
        if city_q and city_q not in text:
            continue
        if kw and kw not in text:
            continue
        if window_from is not None and row.get("when_utc"):
            when = datetime.fromisoformat(str(row["when_utc"]))
            if when < window_from:
                continue
        out.append(row)
    return out


def _bucket_keys(now: datetime, window: str) -> list[str]:
    """Every bucket from the one holding the window start to the one holding now (inclusive).

    The window start is inside its bucket, so the first bucket must be kept; otherwise events
    in the first partial bucket would be counted in the total but missing from the sparkline.
    """
    bucket = WINDOWS[window]["bucket"]
    start = window_start(window, now).astimezone(timezone.utc)
    utc_now = now.astimezone(timezone.utc)
    if bucket == "hour":
        first = start.replace(minute=0, second=0, microsecond=0)
        last = utc_now.replace(minute=0, second=0, microsecond=0)
        steps = int((last - first).total_seconds() // 3600)
        return [(first + timedelta(hours=h)).strftime("%Y-%m-%dT%H:00Z") for h in range(steps + 1)]
    first_day = start.date()
    steps = (utc_now.date() - first_day).days
    return [(first_day + timedelta(days=d)).strftime("%Y-%m-%d") for d in range(steps + 1)]


def _bucket_key(when: datetime, bucket: str) -> str:
    utc = when.astimezone(timezone.utc)
    return utc.strftime("%Y-%m-%dT%H:00Z") if bucket == "hour" else utc.strftime("%Y-%m-%d")


def country_hotspots(
    rows: Iterable[dict[str, Any]],
    *,
    now: datetime,
    window: str,
    limit: int = 15,
) -> list[dict[str, Any]]:
    """Rank countries by event count with a per-country bucketed sparkline.

    Undated events count toward the total but not toward the sparkline (``undated`` says so).
    """
    bucket = WINDOWS[window]["bucket"]
    start = window_start(window, now)
    counts: Counter[str] = Counter()
    names: dict[str, str] = {}
    series: dict[str, Counter[str]] = defaultdict(Counter)
    undated: Counter[str] = Counter()
    for row in rows:
        country_names = row.get("country_names") or []
        for idx, code in enumerate(row.get("countries") or []):
            counts[code] += 1
            if code not in names:
                names[code] = country_names[idx] if idx < len(country_names) else we.country_name(code)
            when_raw = row.get("when_utc")
            if not when_raw:
                undated[code] += 1
                continue
            when = datetime.fromisoformat(str(when_raw))
            if when < start or when > now + timedelta(minutes=5):
                continue
            series[code][_bucket_key(when, bucket)] += 1
    keys = _bucket_keys(now, window)
    out: list[dict[str, Any]] = []
    for code, total in counts.most_common(limit):
        out.append({
            "iso2": code,
            "name": names.get(code) or we.country_name(code),
            "count": total,
            "undated": undated.get(code, 0),
            "bucket": bucket,
            "sparkline": [{"t": k, "count": series[code].get(k, 0)} for k in keys],
        })
    return out


def country_counts(rows: Iterable[dict[str, Any]]) -> dict[str, int]:
    """Event count for every country tagged in the rows (not just the top of the ranking)."""
    counts: Counter[str] = Counter()
    for row in rows:
        for code in row.get("countries") or []:
            counts[code] += 1
    return dict(counts)


def summarize(events: list[dict[str, Any]], locations: list[dict[str, Any]]) -> dict[str, Any]:
    """KPI figures derived from the rows that are shown. ``geocoded_share`` is None with no events."""
    total = len(events)
    geocoded = sum(1 for e in events if is_geocoded(e))
    countries = {c for e in events for c in (e.get("countries") or [])}
    categories = Counter(e.get("category") or "other" for e in events)
    return {
        "events": total,
        "geocoded_events": geocoded,
        "geocoded_share": round(geocoded / total, 4) if total else None,
        "country_level_events": sum(1 for e in events if not is_geocoded(e) and e.get("countries")),
        "countries": len(countries),
        "locations": len(locations),
        "categories": [
            {"category": cat, "label": CATEGORY_LABELS.get(cat, cat), "count": n}
            for cat, n in categories.most_common()
        ],
    }


__all__ = [
    "CATEGORIES",
    "CATEGORY_LABELS",
    "DEFAULT_WINDOW",
    "WINDOWS",
    "category_for_row",
    "country_counts",
    "country_hotspots",
    "filter_events",
    "geo_query",
    "is_geocoded",
    "normalize_world_rows",
    "parse_acled",
    "parse_geo_points",
    "resolve_iso",
    "summarize",
    "window_start",
]
