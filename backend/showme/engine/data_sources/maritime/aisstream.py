"""AISStream websocket reader (free API key in ``AISSTREAM_API_KEY``).

Each call opens one bounded session: subscribe to a bounding box, read for at most
``seconds`` or ``max_messages`` and close. Nothing runs in the background and no vessel
is ever sampled: without a key the caller gets ``key_missing`` and no connection is made.
Parsing is pure so tests feed recorded JSON instead of the network.
"""

from __future__ import annotations

import asyncio
import json
import os
import time
from dataclasses import dataclass, field
from typing import Any, Callable

from showme.engine.services.maritime_model import parse_ais_time

AIS_URL = "wss://stream.aisstream.io/v0/stream"
KEY_ENV = "AISSTREAM_API_KEY"
MESSAGE_TYPES = ["PositionReport", "ShipStaticData"]
GLOBAL_BBOX: tuple[float, float, float, float] = (-90.0, -180.0, 90.0, 180.0)
DEFAULT_MAX_MESSAGES = 5000


class AISError(Exception):
    """The stream refused or failed. The message is shown to the user as the reason."""


@dataclass
class SnapshotResult:
    positions: list[dict[str, Any]] = field(default_factory=list)
    statics: list[dict[str, Any]] = field(default_factory=list)
    messages: int = 0
    started_monotonic: float = 0.0
    elapsed_s: float = 0.0
    error: str | None = None


def key_status() -> dict[str, Any]:
    key = (os.environ.get(KEY_ENV) or "").strip()
    if key:
        return {"status": "configured", "reason": None, "env": KEY_ENV}
    return {
        "status": "key_missing",
        "reason": f"AISStream is free but needs a key. Set {KEY_ENV} (free account at aisstream.io).",
        "env": KEY_ENV,
    }


def api_key() -> str | None:
    return (os.environ.get(KEY_ENV) or "").strip() or None


def build_subscription(key: str, bbox: tuple[float, float, float, float] | None) -> dict[str, Any]:
    lat_min, lon_min, lat_max, lon_max = bbox or GLOBAL_BBOX
    if lon_min <= lon_max:
        boxes = [[[lat_min, lon_min], [lat_max, lon_max]]]
    else:
        # The box crosses the antimeridian: send it as two boxes that together cover it.
        boxes = [[[lat_min, lon_min], [lat_max, 180.0]], [[lat_min, -180.0], [lat_max, lon_max]]]
    return {
        "APIKey": key,
        "BoundingBoxes": boxes,
        "FilterMessageTypes": list(MESSAGE_TYPES),
    }


def _valid_coord(lat: Any, lon: Any) -> bool:
    # AIS uses 91 / 181 for "not available"; those are rejected here.
    return (
        isinstance(lat, (int, float))
        and isinstance(lon, (int, float))
        and -90 <= lat <= 90
        and -180 <= lon <= 180
    )


def _num(value: Any, *, lo: float, hi: float) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value) if lo <= value <= hi else None


def parse_message(raw: dict[str, Any]) -> tuple[str, dict[str, Any]] | None:
    """Turn one AISStream frame into ("position" | "static", row), or None when unusable."""
    if not isinstance(raw, dict):
        return None
    kind = raw.get("MessageType")
    meta = raw.get("MetaData") or {}
    body = (raw.get("Message") or {})
    mmsi_raw = meta.get("MMSI") or meta.get("MMSI_String")
    try:
        mmsi = int(mmsi_raw)
    except (TypeError, ValueError):
        return None
    name = str(meta.get("ShipName") or "").strip() or None
    if kind == "PositionReport":
        pos = body.get("PositionReport") or {}
        lat = pos.get("Latitude", meta.get("latitude"))
        lon = pos.get("Longitude", meta.get("longitude"))
        if not _valid_coord(lat, lon):
            return None
        ts = parse_ais_time(meta.get("time_utc"))
        if ts is None:
            return None
        heading = _num(pos.get("TrueHeading"), lo=0, hi=359)
        return "position", {
            "mmsi": mmsi,
            "ts": ts,
            "lat": float(lat),
            "lon": float(lon),
            "sog": _num(pos.get("Sog"), lo=0, hi=102.2),
            "cog": _num(pos.get("Cog"), lo=0, hi=359.9),  # AIS 360 means "not available"
            "heading": heading,
            "name": name,
        }
    if kind == "ShipStaticData":
        st = body.get("ShipStaticData") or {}
        imo = st.get("ImoNumber")
        imo_int = int(imo) if isinstance(imo, int) and imo > 0 else None
        dest = str(st.get("Destination") or "").strip().upper() or None
        ship_type = st.get("Type")
        return "static", {
            "mmsi": mmsi,
            "imo": imo_int,
            "name": str(st.get("Name") or name or "").strip() or None,
            "destination": dest,
            "ship_type": int(ship_type) if isinstance(ship_type, int) else None,
        }
    return None


ConnectFactory = Callable[[str], Any]


def _default_connect(url: str) -> Any:
    import websockets

    return websockets.connect(url, open_timeout=10, close_timeout=2, max_size=2**20)


async def read_snapshot(
    key: str,
    bbox: tuple[float, float, float, float] | None,
    *,
    seconds: float,
    max_messages: int = DEFAULT_MAX_MESSAGES,
    connect: ConnectFactory | None = None,
) -> SnapshotResult:
    """Read one bounded session. Partial data is returned with ``error`` set when the stream drops."""
    result = SnapshotResult(started_monotonic=time.monotonic())
    factory = connect or _default_connect
    deadline = result.started_monotonic + max(1.0, seconds)
    try:
        async with factory(AIS_URL) as ws:
            await ws.send(json.dumps(build_subscription(key, bbox)))
            while result.messages < max_messages:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                try:
                    frame = await asyncio.wait_for(ws.recv(), timeout=remaining)
                except asyncio.TimeoutError:
                    break
                try:
                    raw = json.loads(frame)
                except (TypeError, ValueError):
                    continue
                if isinstance(raw, dict) and raw.get("error"):
                    raise AISError(str(raw["error"])[:200])
                result.messages += 1
                parsed = parse_message(raw)
                if parsed is None:
                    continue
                kind, row = parsed
                (result.positions if kind == "position" else result.statics).append(row)
    except AISError as exc:
        result.error = str(exc)
    except Exception as exc:  # network, TLS, handshake: named, never hidden
        result.error = f"{type(exc).__name__}: {str(exc)[:160] or 'connection failed'}"
    result.elapsed_s = round(time.monotonic() - result.started_monotonic, 2)
    return result
