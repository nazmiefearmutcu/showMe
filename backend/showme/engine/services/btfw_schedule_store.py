"""Filesystem store for rolling walk-forward re-fit schedules.

A schedule says: re-run this walk-forward backtest every daily, weekly or monthly
cadence. Each run is persisted with its per-window out-of-sample results and its
drift events, so the history can be charted later without re-running anything.

Storage: ``<app_home>/schedules/btfw/{id}.json``. Mirrors ``showme.bots.store``:
ids are validated before a path is built, writes are atomic (tmp file, fsync,
``os.replace``), and a half-written ``*.tmp`` file is skipped on read.

Schedules run while the desktop app is open: ``due()`` lists the schedules whose
``next_run_at`` has passed, and the run-due route executes them. A run never
catches up several missed cadences at once; the next run is one cadence after
the time it actually ran.
"""

from __future__ import annotations

import json
import logging
import math
import os
import re
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterator

LOG = logging.getLogger("showme.engine.services.btfw_schedule_store")

CADENCE_DAYS: dict[str, int] = {"daily": 1, "weekly": 7, "monthly": 30}
WINDOW_LENGTHS: tuple[str, ...] = ("30d", "90d", "180d", "1Y", "2Y", "3Y")
INTERVALS: tuple[str, ...] = ("1d", "1h", "1wk")
WALK_MODES: tuple[str, ...] = ("anchored", "rolling")
MAX_RUNS = 100
MAX_WINDOWS_PER_RUN = 200

_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_SYMBOL_RE = re.compile(r"^[A-Za-z0-9.\-=^]{1,16}$")


class UnknownSchedule(KeyError):
    """Raised when a schedule id is not in the store."""


class ScheduleSpecError(ValueError):
    """A schedule payload with a missing or out-of-range field; the message names it."""


def _validate_id(schedule_id: str) -> str:
    if not isinstance(schedule_id, str) or not _ID_RE.fullmatch(schedule_id):
        raise ValueError("invalid id")
    return schedule_id


def _iso(ts: datetime) -> str:
    return ts.astimezone(timezone.utc).isoformat()


def _number(payload: dict[str, Any], key: str, default: float, low: float, high: float) -> float:
    raw = payload.get(key, default)
    if raw in (None, ""):
        raw = default
    try:
        value = float(raw)
    except (TypeError, ValueError):
        raise ScheduleSpecError(f"{key} must be a number, got {raw!r}.") from None
    if not math.isfinite(value) or not low <= value <= high:
        raise ScheduleSpecError(f"{key} must be between {low:g} and {high:g}, got {raw!r}.")
    return value


def validate_spec(payload: dict[str, Any]) -> dict[str, Any]:
    """Normalise a create payload. Raises ScheduleSpecError naming the bad field."""
    if not isinstance(payload, dict):
        raise ScheduleSpecError("body must be a JSON object")
    symbol = str(payload.get("symbol") or "").strip().upper()
    if not _SYMBOL_RE.fullmatch(symbol):
        raise ScheduleSpecError("symbol is required (letters, digits, dot, dash, equals or caret, up to 16 characters)")
    strategy_id = str(payload.get("strategy_id") or "sma_crossover").strip()
    if not strategy_id or len(strategy_id) > 64:
        raise ScheduleSpecError("strategy_id must be 1 to 64 characters")
    window = str(payload.get("window_length") or "3Y").strip()
    if window not in WINDOW_LENGTHS:
        raise ScheduleSpecError(f"window_length must be one of {', '.join(WINDOW_LENGTHS)}, got {window!r}.")
    walk_steps = _number(payload, "walk_steps", 5, 2, 200)
    if walk_steps != int(walk_steps):
        raise ScheduleSpecError(f"walk_steps must be a whole number, got {payload.get('walk_steps')!r}.")
    train_pct = _number(payload, "train_pct", 0.7, 0.1, 0.95)
    commission = _number(payload, "commission_bps", 5.0, 0.0, 100.0)
    walk_mode = str(payload.get("walk_mode") or "anchored").strip()
    if walk_mode not in WALK_MODES:
        raise ScheduleSpecError("walk_mode must be 'anchored' or 'rolling'")
    interval = str(payload.get("interval") or "1d").strip()
    if interval not in INTERVALS:
        raise ScheduleSpecError(f"interval must be one of {', '.join(INTERVALS)}")
    cadence = str(payload.get("cadence") or "weekly").strip().lower()
    if cadence not in CADENCE_DAYS:
        raise ScheduleSpecError(f"cadence must be one of {', '.join(CADENCE_DAYS)}")
    benchmark = str(payload.get("benchmark") or "SPY").strip().upper()
    if not _SYMBOL_RE.fullmatch(benchmark):
        raise ScheduleSpecError("benchmark must be a symbol or empty")
    enabled = payload.get("enabled", True)
    return {
        "symbol": symbol,
        "strategy_id": strategy_id,
        "window_length": window,
        "walk_steps": int(walk_steps),
        "train_pct": round(train_pct, 4),
        "walk_mode": walk_mode,
        "commission_bps": round(commission, 4),
        "interval": interval,
        "benchmark": benchmark,
        "cadence": cadence,
        "enabled": bool(enabled) if isinstance(enabled, bool) else str(enabled).lower() in {"1", "true", "yes", "on"},
    }


def _summary(record: dict[str, Any]) -> dict[str, Any]:
    runs = record.get("runs") or []
    last = runs[-1] if runs else None
    return {
        **{k: v for k, v in record.items() if k != "runs"},
        "run_count": len(runs),
        "last_run": None if last is None else {
            "run_id": last.get("run_id"),
            "ran_at": last.get("ran_at"),
            "status": last.get("status"),
            "summary": last.get("summary"),
        },
    }


class BtfwScheduleStore:
    def __init__(self, dir_path: Path) -> None:
        self._dir = dir_path
        self._dir.mkdir(parents=True, exist_ok=True)

    @classmethod
    def fresh(cls) -> "BtfwScheduleStore":
        from showme.app_paths import app_home
        return cls(app_home() / "schedules" / "btfw")

    def _path(self, schedule_id: str) -> Path:
        _validate_id(schedule_id)
        return self._dir / f"{schedule_id}.json"

    def _iter_files(self) -> Iterator[Path]:
        if not self._dir.exists():
            return iter(())
        return (p for p in self._dir.glob("*.json") if not p.name.endswith(".tmp"))

    def _read(self, path: Path) -> dict[str, Any] | None:
        try:
            raw = path.read_text(encoding="utf-8")
        except OSError as exc:
            LOG.warning("skip unreadable schedule %s: %s", path.name, exc)
            return None
        if not raw.strip():
            LOG.warning("skip empty schedule file %s (possible crashed write)", path.name)
            return None
        try:
            data = json.loads(raw)
        except json.JSONDecodeError as exc:
            LOG.warning("skip corrupt schedule %s: %s", path.name, exc)
            return None
        if not isinstance(data, dict):
            return None
        data["id"] = path.stem
        data.setdefault("runs", [])
        return data

    def _write(self, record: dict[str, Any]) -> None:
        path = self._path(record["id"])
        tmp = path.with_suffix(path.suffix + ".tmp")
        with open(tmp, "w", encoding="utf-8") as fh:
            fh.write(json.dumps(record, ensure_ascii=False, separators=(",", ":"), default=str))
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)

    def list(self, now: datetime | None = None) -> list[dict[str, Any]]:
        """Schedule summaries (no run bodies), newest first, with a ``due`` flag."""
        moment = now or datetime.now(timezone.utc)
        out: list[dict[str, Any]] = []
        for f in self._iter_files():
            record = self._read(f)
            if record is None:
                continue
            summary = _summary(record)
            summary["due"] = self._is_due(record, moment)
            out.append(summary)
        return sorted(out, key=lambda r: str(r.get("created_at") or ""), reverse=True)

    def get(self, schedule_id: str) -> dict[str, Any]:
        path = self._path(schedule_id)
        if not path.exists():
            raise UnknownSchedule(schedule_id)
        record = self._read(path)
        if record is None:
            raise UnknownSchedule(schedule_id)
        return record

    def create(self, payload: dict[str, Any], now: datetime | None = None) -> dict[str, Any]:
        moment = now or datetime.now(timezone.utc)
        spec = validate_spec(payload)
        schedule_id = uuid.uuid4().hex
        record: dict[str, Any] = {
            **spec,
            "id": schedule_id,
            "created_at": _iso(moment),
            "updated_at": _iso(moment),
            "last_run_at": None,
            "next_run_at": _iso(moment + timedelta(days=CADENCE_DAYS[spec["cadence"]])),
            "runs": [],
        }
        self._write(record)
        return record

    def delete(self, schedule_id: str) -> bool:
        path = self._path(schedule_id)
        if not path.exists():
            return False
        path.unlink()
        return True

    def record_run(self, schedule_id: str, run: dict[str, Any], now: datetime | None = None) -> dict[str, Any]:
        """Append one run (with its per-window results) and move the next run one cadence on."""
        moment = now or datetime.now(timezone.utc)
        record = self.get(schedule_id)
        stored = dict(run)
        stored["windows"] = list(stored.get("windows") or [])[:MAX_WINDOWS_PER_RUN]
        runs = [*record.get("runs", []), stored][-MAX_RUNS:]
        record["runs"] = runs
        record["last_run_at"] = _iso(moment)
        record["next_run_at"] = _iso(moment + timedelta(days=CADENCE_DAYS.get(record.get("cadence"), 7)))
        record["updated_at"] = _iso(moment)
        self._write(record)
        return record

    def due(self, now: datetime | None = None) -> list[str]:
        """Ids of enabled schedules whose next run time has passed."""
        moment = now or datetime.now(timezone.utc)
        return [r["id"] for f in self._iter_files()
                if (r := self._read(f)) is not None and self._is_due(r, moment)]

    @staticmethod
    def _is_due(record: dict[str, Any], moment: datetime) -> bool:
        if not record.get("enabled", True):
            return False
        raw = record.get("next_run_at")
        if not raw:
            return False
        try:
            nxt = datetime.fromisoformat(str(raw))
        except ValueError:
            return False
        if nxt.tzinfo is None:
            nxt = nxt.replace(tzinfo=timezone.utc)
        return nxt <= moment
