"""Pure helpers for the VSL maritime view: geometry, parsing and speed bands.

No I/O here, so every rule is unit-tested without a network or a database.
"""

from __future__ import annotations

import math
import re
from datetime import datetime, timezone
from typing import Any

EARTH_RADIUS_NM = 3440.065
MOVING_SOG_KN = 0.5
MAX_IMO_LOOKUP = 50
_IMO_RE = re.compile(r"^\d{7}$")
_MMSI_RE = re.compile(r"^\d{9}$")
_TS_RE = re.compile(r"^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})")


def haversine_nm(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    """Great-circle distance in nautical miles."""
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * EARTH_RADIUS_NM * math.asin(min(1.0, math.sqrt(a)))


def route_progress(
    origin: tuple[float, float] | None,
    destination: tuple[float, float] | None,
    current: tuple[float, float] | None,
) -> float | None:
    """Share of the origin-destination distance covered, 0..1.

    Returns None unless all three points are known. A progress value is never
    estimated from an unknown endpoint.
    """
    if origin is None or destination is None or current is None:
        return None
    total = haversine_nm(*origin, *destination)
    if total <= 0:
        return None
    left = haversine_nm(*current, *destination)
    return max(0.0, min(1.0, 1.0 - left / total))


def in_bbox(lat: float | None, lon: float | None, bbox: tuple[float, float, float, float] | None) -> bool:
    """True when the point lies in (lat_min, lon_min, lat_max, lon_max); antimeridian boxes wrap."""
    if bbox is None:
        return True
    if lat is None or lon is None:
        return False
    lat_min, lon_min, lat_max, lon_max = bbox
    if not (lat_min <= lat <= lat_max):
        return False
    if lon_min <= lon_max:
        return lon_min <= lon <= lon_max
    return lon >= lon_min or lon <= lon_max


def parse_bbox(raw: str | None) -> tuple[float, float, float, float] | None:
    """Parse ``lat_min,lon_min,lat_max,lon_max``. Raises ValueError on bad input."""
    if raw is None or not str(raw).strip():
        return None
    parts = [p.strip() for p in str(raw).split(",")]
    if len(parts) != 4:
        raise ValueError("bbox needs four numbers: lat_min,lon_min,lat_max,lon_max")
    lat_min, lon_min, lat_max, lon_max = (float(p) for p in parts)
    if not (-90 <= lat_min <= 90 and -90 <= lat_max <= 90):
        raise ValueError("bbox latitudes must be between -90 and 90")
    if not (-180 <= lon_min <= 180 and -180 <= lon_max <= 180):
        raise ValueError("bbox longitudes must be between -180 and 180")
    if lat_min > lat_max:
        raise ValueError("bbox lat_min must not exceed lat_max")
    return lat_min, lon_min, lat_max, lon_max


def parse_id_list(raw: str | None, *, kind: str, limit: int = MAX_IMO_LOOKUP) -> tuple[list[str], list[str]]:
    """Split a comma list of 7-digit IMO or 9-digit MMSI numbers into (valid, rejected)."""
    pattern = _IMO_RE if kind == "imo" else _MMSI_RE
    valid: list[str] = []
    rejected: list[str] = []
    for token in re.split(r"[\s,;]+", str(raw or "").strip()):
        if not token:
            continue
        if pattern.match(token):
            if token not in valid and len(valid) < limit:
                valid.append(token)
        else:
            rejected.append(token)
    return valid, rejected


def overflow_ids(raw: str | None, *, kind: str) -> list[str]:
    """Well-formed identifiers beyond the per-request lookup limit: they are named, never silently dropped."""
    valid, _ = parse_id_list(raw, kind=kind, limit=10**9)
    return valid[MAX_IMO_LOOKUP:]


def parse_ais_time(raw: Any) -> str | None:
    """Normalise an AIS ``time_utc`` string to ``YYYY-MM-DDTHH:MM:SSZ``; None when unreadable."""
    if not isinstance(raw, str):
        return None
    match = _TS_RE.match(raw.strip())
    if not match:
        return None
    try:
        dt = datetime.strptime(f"{match.group(1)} {match.group(2)}", "%Y-%m-%d %H:%M:%S")
    except ValueError:
        return None
    return dt.replace(tzinfo=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def speed_band(sog: float | None) -> str:
    """Colour band key for a speed over ground in knots. Unknown speed is its own band."""
    if sog is None:
        return "unknown"
    if sog < MOVING_SOG_KN:
        return "anchored"
    if sog < 8:
        return "slow"
    if sog < 15:
        return "cruise"
    return "fast"


def is_moving(sog: float | None) -> bool | None:
    """True/False from speed, None when the speed is not reported."""
    if sog is None:
        return None
    return sog >= MOVING_SOG_KN


def average(values: list[float]) -> float | None:
    """Mean of the given values, None when empty (never zero)."""
    clean = [v for v in values if v is not None]
    if not clean:
        return None
    return round(sum(clean) / len(clean), 2)
