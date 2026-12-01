"""GDELT 2.0 event export — keyless, geocoded events every 15 minutes.

GDELT's GEO 2.0 API (``api/v2/geo/geo``) now answers 404 for every request,
so GEO's map pins come from the raw event export instead: each 15-minute
``<YYYYMMDDHHMMSS>.export.CSV.zip`` lists CAMEO-coded events with the
action's place name and latitude / longitude. The files are immutable, so a
downloaded file is cached for the life of the process.

Columns used (GDELT 2.0 event table, 61 tab-separated columns):
1 SQLDATE · 28 EventRootCode · 30 GoldsteinScale · 31 NumMentions ·
34 AvgTone · 52 ActionGeo_FullName · 53 ActionGeo_CountryCode (FIPS) ·
56 ActionGeo_Lat · 57 ActionGeo_Long · 59 DATEADDED · 60 SOURCEURL.
"""

from __future__ import annotations

import asyncio
import io
import re
import zipfile
from datetime import datetime, timedelta, timezone
from typing import Any

import httpx

from showme.engine.data_sources.news.geo_feeds import GeoFeedError

LASTUPDATE_URL = "https://data.gdeltproject.org/gdeltv2/lastupdate.txt"
EXPORT_URL = "https://data.gdeltproject.org/gdeltv2/{stamp}.export.CSV.zip"
DEFAULT_FILES = 8  # two hours of updates
_STAMP_RE = re.compile(r"(\d{14})\.export\.CSV\.zip")

# CAMEO root codes -> GEO categories. Economy, regulation and crypto are not
# CAMEO concepts, so those categories have no event pins (said in the reason).
ROOT_CATEGORY: dict[str, str] = {
    **{code: "diplomacy" for code in ("01", "02", "03", "04", "05", "06", "07", "08")},
    **{code: "security" for code in ("09", "10", "11", "12", "14", "16")},
    **{code: "conflict" for code in ("13", "15", "17", "18", "19", "20")},
}
CAMEO_ROOT_LABEL: dict[str, str] = {
    "01": "Public statement", "02": "Appeal", "03": "Intent to cooperate", "04": "Consult",
    "05": "Diplomatic cooperation", "06": "Material cooperation", "07": "Provide aid", "08": "Yield",
    "09": "Investigate", "10": "Demand", "11": "Disapprove", "12": "Reject", "13": "Threaten",
    "14": "Protest", "15": "Force posture", "16": "Reduce relations", "17": "Coerce", "18": "Assault",
    "19": "Fight", "20": "Mass violence",
}

_file_cache: dict[str, list[list[str]]] = {}
_lock = asyncio.Lock()


class GdeltEventsError(GeoFeedError):
    """The export index or files could not be read."""


def previous_stamps(latest: str, count: int) -> list[str]:
    """The ``count`` most recent 15-minute stamps ending at ``latest`` (newest first)."""
    t = datetime.strptime(latest, "%Y%m%d%H%M%S")
    return [(t - timedelta(minutes=15 * i)).strftime("%Y%m%d%H%M%S") for i in range(max(1, count))]


def parse_export(blob: bytes) -> list[list[str]]:
    """Rows of one zipped export file (malformed rows dropped)."""
    with zipfile.ZipFile(io.BytesIO(blob)) as zf:
        names = zf.namelist()
        if not names:
            return []
        text = zf.read(names[0]).decode("utf-8", "replace")
    return [cols for cols in (line.split("\t") for line in text.splitlines() if line) if len(cols) >= 61]


def _float(v: str) -> float | None:
    try:
        x = float(v)
    except (TypeError, ValueError):
        return None
    return x if x == x and abs(x) != float("inf") else None


def aggregate_places(rows: list[list[str]], category: str = "all") -> list[dict[str, Any]]:
    """Group geocoded events by place: count, mentions, mean Goldstein / tone,
    newest time and the most-mentioned source URL. Rows without coordinates
    are skipped; ``category`` filters by CAMEO root."""
    places: dict[tuple[float, float, str], dict[str, Any]] = {}
    for c in rows:
        root = c[28].zfill(2)
        cat = ROOT_CATEGORY.get(root, "other")
        if category not in ("all", "") and cat != category:
            continue
        lat, lon = _float(c[56]), _float(c[57])
        if lat is None or lon is None or not (-90 <= lat <= 90 and -180 <= lon <= 180) or (lat == 0 and lon == 0):
            continue
        name = c[52].strip() or None
        key = (round(lat, 2), round(lon, 2), name or "")
        mentions = int(_float(c[31]) or 0)
        p = places.get(key)
        if p is None:
            p = places[key] = {
                "lat": round(lat, 4), "lon": round(lon, 4), "name": name, "count": 0, "mentions": 0,
                "goldstein_sum": 0.0, "goldstein_n": 0, "tone_sum": 0.0, "tone_n": 0,
                "latest": "", "url": None, "url_mentions": -1, "roots": {},
            }
        p["count"] += 1
        p["mentions"] += mentions
        g, tone = _float(c[30]), _float(c[34])
        if g is not None:
            p["goldstein_sum"] += g
            p["goldstein_n"] += 1
        if tone is not None:
            p["tone_sum"] += tone
            p["tone_n"] += 1
        if c[59] > p["latest"]:
            p["latest"] = c[59]
        if mentions > p["url_mentions"] and c[60].startswith(("http://", "https://")):
            p["url"], p["url_mentions"] = c[60], mentions
        p["roots"][root] = p["roots"].get(root, 0) + 1
    out = []
    for p in places.values():
        top_root = max(p["roots"].items(), key=lambda kv: kv[1])[0] if p["roots"] else None
        when = None
        if p["latest"]:
            when = datetime.strptime(p["latest"], "%Y%m%d%H%M%S").replace(tzinfo=timezone.utc).isoformat()
        out.append({
            "lat": p["lat"],
            "lon": p["lon"],
            "name": p["name"],
            "count": p["count"],
            "mentions": p["mentions"],
            "goldstein": round(p["goldstein_sum"] / p["goldstein_n"], 2) if p["goldstein_n"] else None,
            "tone": round(p["tone_sum"] / p["tone_n"], 2) if p["tone_n"] else None,
            "when_utc": when,
            "url": p["url"],
            "category": ROOT_CATEGORY.get(top_root or "", "other"),
            "event_type": CAMEO_ROOT_LABEL.get(top_root or "", "Event"),
        })
    out.sort(key=lambda r: (-r["count"], -r["mentions"]))
    return out


async def latest_rows(
    client: httpx.AsyncClient,
    files: int = DEFAULT_FILES,
    timeout: float = 15.0,
    budget: float | None = None,
) -> tuple[list[list[str]], dict[str, Any]]:
    """Rows of the newest ``files`` export files plus a coverage note.

    Raises GdeltEventsError when the index cannot be read; a single missing
    file is reported in the note, not fatal. With ``budget`` (seconds) the
    files still downloading when it runs out are skipped and counted as not
    read, so a cold start returns the files that arrived instead of nothing.
    """
    loop = asyncio.get_running_loop()
    deadline = loop.time() + budget if budget else None
    try:
        resp = await client.get(LASTUPDATE_URL, timeout=min(timeout, budget) if budget else timeout)
    except httpx.HTTPError as exc:
        raise GdeltEventsError(f"GDELT export index unreachable: {type(exc).__name__}") from exc
    if resp.status_code == 429:
        raise GdeltEventsError("GDELT export is rate limited (HTTP 429); retry later")
    if resp.status_code >= 400:
        raise GdeltEventsError(f"GDELT export index returned HTTP {resp.status_code}")
    m = _STAMP_RE.search(resp.text)
    if not m:
        raise GdeltEventsError("GDELT export index did not name an export file")
    stamps = previous_stamps(m.group(1), files)

    async def fetch(stamp: str) -> list[list[str]] | None:
        if stamp in _file_cache:
            return _file_cache[stamp]
        try:
            r = await client.get(EXPORT_URL.format(stamp=stamp), timeout=timeout)
            if r.status_code != 200:
                return None
            rows = parse_export(r.content)
        except (httpx.HTTPError, zipfile.BadZipFile):
            return None
        async with _lock:
            _file_cache[stamp] = rows
            if len(_file_cache) > 4 * DEFAULT_FILES:  # keep memory bounded
                for old in sorted(_file_cache)[: len(_file_cache) - 4 * DEFAULT_FILES]:
                    _file_cache.pop(old, None)
        return rows

    tasks = [asyncio.ensure_future(fetch(s)) for s in stamps]
    remaining = None if deadline is None else max(0.5, deadline - loop.time())
    done, pending = await asyncio.wait(tasks, timeout=remaining)
    for task in pending:
        task.cancel()
    results = [task.result() if task in done else None for task in tasks]
    rows = [row for chunk in results if chunk for row in chunk]
    got = sum(1 for chunk in results if chunk is not None)
    newest = datetime.strptime(stamps[0], "%Y%m%d%H%M%S").replace(tzinfo=timezone.utc)
    oldest = datetime.strptime(stamps[-1], "%Y%m%d%H%M%S").replace(tzinfo=timezone.utc) - timedelta(minutes=15)
    return rows, {
        "files_requested": len(stamps),
        "files_read": got,
        "window_from": oldest.isoformat(),
        "window_to": newest.isoformat(),
    }
