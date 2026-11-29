"""Nearby infrastructure around a point: ports and airports from a bundled public-domain dataset.

The dataset lives at ``showme/data/nearby_infra.json`` and is read locally. No network call
is made. Its shape is::

    {
      "as_of": "YYYY-MM-DD",
      "sources": [{"id": "...", "name": "...", "url": "...", "licence": "..."}],
      "licence": "one line naming the licence of the combined file",
      "items": [{"kind": "port|airport|power_plant", "name": "...", "lat": 0.0, "lon": 0.0,
                 "source": "<source id>", "id": "<source's own id>"}]
    }

Rules that keep the answer honest:

* A missing or unreadable dataset is a named state (``dataset_missing`` / ``dataset_invalid``),
  never an empty list that could be read as "nothing nearby".
* A kind with no rows in the dataset is listed in ``kinds_missing`` so the UI can say which
  categories are not covered yet.
* Distances are great-circle (haversine) kilometres, rounded to 0.1 km.
"""

from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

DATASET_PATH = Path(__file__).resolve().parents[2] / "data" / "nearby_infra.json"
DEFAULT_RADIUS_KM = 150.0
MAX_RADIUS_KM = 500.0
KINDS: tuple[str, ...] = ("port", "airport", "power_plant")
EARTH_RADIUS_KM = 6371.0088

_CACHE: dict[str, Any] = {"key": None, "value": None}


def haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Great-circle distance in kilometres between two WGS84 points."""
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * EARTH_RADIUS_KM * math.asin(min(1.0, math.sqrt(a)))


def _coord(value: Any, low: float, high: float) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(number) or number < low or number > high:
        return None
    return number


def parse_location(lat: Any, lon: Any) -> tuple[float, float] | None:
    """Validated (lat, lon) or None. Booleans, NaN and out-of-range values are rejected."""
    la = _coord(lat, -90.0, 90.0)
    lo = _coord(lon, -180.0, 180.0)
    if la is None or lo is None:
        return None
    return la, lo


def parse_radius(value: Any) -> float | None:
    if value in (None, ""):
        return DEFAULT_RADIUS_KM
    if isinstance(value, bool):
        return None
    try:
        radius = float(value)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(radius) or radius <= 0 or radius > MAX_RADIUS_KM:
        return None
    return radius


def load_dataset(path: Path | None = None) -> tuple[dict[str, Any] | None, str | None]:
    """Return ``(dataset, problem)``. Exactly one of the two is None.

    The parsed file is cached per path and modification time, so editing the dataset
    takes effect without a restart.
    """
    target = path or DATASET_PATH
    if not target.exists():
        return None, "dataset_missing"
    try:
        stamp = (str(target), target.stat().st_mtime_ns)
    except OSError:
        return None, "dataset_invalid"
    if _CACHE["key"] == stamp and _CACHE["value"] is not None:
        return _CACHE["value"], None
    try:
        raw = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None, "dataset_invalid"
    if not isinstance(raw, dict) or not isinstance(raw.get("items"), list):
        return None, "dataset_invalid"
    _CACHE["key"] = stamp
    _CACHE["value"] = raw
    return raw, None


def nearby(
    lat: Any,
    lon: Any,
    *,
    radius_km: Any = DEFAULT_RADIUS_KM,
    kinds: list[str] | None = None,
    dataset: dict[str, Any] | None = None,
    dataset_problem: str | None = None,
    path: Path | None = None,
) -> dict[str, Any]:
    """List dataset items within ``radius_km`` of the point, nearest first.

    ``dataset`` may be passed directly (tests); otherwise the bundled file is loaded.
    """
    point = parse_location(lat, lon)
    radius = parse_radius(radius_km)
    requested = [str(k).strip() for k in kinds if str(k).strip()] if kinds else []
    valid_kinds = [k for k in dict.fromkeys(requested) if k in KINDS]
    wanted = valid_kinds or list(KINDS)
    base: dict[str, Any] = {
        "center": {"lat": point[0], "lon": point[1]} if point else None,
        "radius_km": radius,
        "kinds_requested": wanted,
        "items": [],
        "counts": {},
        "kinds_missing": [],
        "dataset": None,
        "attribution": None,
    }
    if point is None:
        return {**base, "status": "invalid_location", "reason": "lat and lon must be finite numbers in range."}
    if radius is None:
        return {**base, "status": "invalid_radius",
                "reason": f"radius_km must be between 0 and {MAX_RADIUS_KM:g} km."}
    if requested and not valid_kinds:
        # An unknown kind must not silently widen the search to every kind.
        return {**base, "status": "invalid_kinds",
                "reason": f"kinds must be one or more of: {', '.join(KINDS)}."}

    if dataset is None:
        if dataset_problem is None:
            dataset, dataset_problem = load_dataset(path)
    if dataset is None:
        reason = (
            f"The bundled infrastructure dataset is not installed at {DATASET_PATH.name}."
            if dataset_problem == "dataset_missing"
            else "The bundled infrastructure dataset could not be read."
        )
        return {**base, "status": dataset_problem or "dataset_missing", "reason": reason}

    sources = dataset.get("sources") if isinstance(dataset.get("sources"), list) else []
    meta = {
        "as_of": dataset.get("as_of"),
        "licence": dataset.get("licence"),
        "sources": sources,
    }
    attribution = "; ".join(
        f"{s.get('name')} ({s.get('licence')})" for s in sources if isinstance(s, dict) and s.get("name")
    ) or None

    hits: list[dict[str, Any]] = []
    present_kinds: set[str] = set()
    skipped = 0
    for raw in dataset.get("items", []):
        if not isinstance(raw, dict):
            skipped += 1
            continue
        kind = str(raw.get("kind") or "")
        if kind not in KINDS:
            skipped += 1
            continue
        la = _coord(raw.get("lat"), -90.0, 90.0)
        lo = _coord(raw.get("lon"), -180.0, 180.0)
        if la is None or lo is None or not str(raw.get("name") or "").strip():
            skipped += 1
            continue
        present_kinds.add(kind)
        if kind not in wanted:
            continue
        distance = haversine_km(point[0], point[1], la, lo)
        if distance > radius:
            continue
        hits.append({
            "kind": kind,
            "name": str(raw.get("name")).strip(),
            "lat": la,
            "lon": lo,
            "distance_km": round(distance, 1),
            "source": raw.get("source"),
            "id": raw.get("id"),
        })

    hits.sort(key=lambda h: (h["distance_km"], h["name"]))
    counts: dict[str, int] = {}
    for hit in hits:
        counts[hit["kind"]] = counts.get(hit["kind"], 0) + 1
    missing = [k for k in wanted if k not in present_kinds]
    status = "ok" if hits else "no_results"
    reason = None
    if status == "no_results":
        reason = f"No {', '.join(wanted)} in the dataset within {radius:g} km of this location."
    return {
        **base,
        "status": status,
        "reason": reason,
        "items": hits,
        "counts": counts,
        "kinds_missing": missing,
        "dataset": meta,
        "attribution": attribution,
        "skipped_rows": skipped,
    }
