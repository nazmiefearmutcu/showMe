"""Per-order stage timings.

Stages: ``received`` (t=0), ``risk_checked``, ``sent``, ``acknowledged``.
Offsets are milliseconds from ``received`` measured with ``perf_counter``.
Statistics cover only the broker round-trip (``sent`` to ``acknowledged``),
never the full request, so they are labelled that way in the UI.
"""
from __future__ import annotations

import math
import threading
import time
from collections import deque
from datetime import datetime, timedelta, timezone
from typing import Any

RING_PER_BROKER = 200
_LOCK = threading.Lock()


class Stopwatch:
    def __init__(self) -> None:
        self._t0 = time.perf_counter()
        self.received_at = datetime.now(tz=timezone.utc)
        self.stages: dict[str, float] = {"received": 0.0}

    def mark(self, stage: str) -> None:
        self.stages[stage] = round((time.perf_counter() - self._t0) * 1000.0, 3)


class LatencyTracker:
    def __init__(self) -> None:
        self._rings: dict[str, deque[dict[str, Any]]] = {}

    def record(
        self,
        *,
        broker: str,
        symbol: str,
        origin: str,
        outcome: str,
        watch: Stopwatch,
        order_id: str | None = None,
    ) -> dict[str, Any]:
        entry = {
            "ts": watch.received_at.isoformat(),
            "broker": broker,
            "symbol": symbol,
            "origin": origin,
            "outcome": outcome,
            "order_id": order_id,
            "stages": dict(watch.stages),
            "round_trip_ms": _round_trip(watch.stages),
        }
        with _LOCK:
            ring = self._rings.setdefault(broker, deque(maxlen=RING_PER_BROKER))
            ring.append(entry)
        return entry

    def recent(self, broker: str | None = None, limit: int = 50) -> list[dict[str, Any]]:
        with _LOCK:
            names = [broker] if broker else list(self._rings)
            rows = [row for name in names for row in self._rings.get(name, ())]
        rows.sort(key=lambda r: r["ts"], reverse=True)
        return rows[: max(1, min(limit, RING_PER_BROKER))]

    def stats(self, window_hours: float = 24.0) -> dict[str, dict[str, Any]]:
        cutoff = datetime.now(tz=timezone.utc) - timedelta(hours=window_hours)
        out: dict[str, dict[str, Any]] = {}
        with _LOCK:
            snapshot = {name: list(ring) for name, ring in self._rings.items()}
        for name, rows in snapshot.items():
            samples = [
                r["round_trip_ms"]
                for r in rows
                if r["round_trip_ms"] is not None
                and datetime.fromisoformat(r["ts"]) >= cutoff
            ]
            out[name] = {
                "count": len(samples),
                "p50_ms": _percentile(samples, 50),
                "p95_ms": _percentile(samples, 95),
                "window_hours": window_hours,
                "basis": "broker round-trip only (sent to acknowledged)",
            }
        return out


def _round_trip(stages: dict[str, float]) -> float | None:
    if "sent" in stages and "acknowledged" in stages:
        return round(stages["acknowledged"] - stages["sent"], 3)
    return None


def _percentile(samples: list[float], pct: float) -> float | None:
    if not samples:
        return None
    ordered = sorted(samples)
    rank = max(1, math.ceil(pct / 100.0 * len(ordered)))
    return round(ordered[rank - 1], 3)


TRACKER = LatencyTracker()
