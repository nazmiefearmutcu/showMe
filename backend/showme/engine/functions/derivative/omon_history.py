"""Local OMON history: daily ATM IV, daily per-strike OI and intraday snapshots.

No free keyless API serves historical implied vol or intraday open-interest
series, so OMON keeps its own record under ``<app_home>/state/omon_history.json``
each time a live chain is fetched. Nothing is back-filled or simulated:

* ``daily``: the most recent chain of each UTC day per underlier (the day's
  close proxy). It feeds IV rank / percentile and the build-up baseline.
* ``intraday``: timestamped per-strike snapshots for one expiry and day, written
  only from live chains and at most once per ``INTRADAY_MIN_GAP_S`` seconds.
  Gaps between snapshots are shown as gaps, never interpolated.

A strike map is ``{"<strike:.4f>": [call_oi, put_oi, call_last, put_last]}``
with None for every unknown value.
"""

from __future__ import annotations

import json
import os
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from showme.app_paths import state_path

HISTORY_FILE = "omon_history.json"
INTRADAY_MIN_GAP_S = 300
INTRADAY_MAX_POINTS = 240
DAILY_RETENTION_DAYS = 400
INTRADAY_RETENTION_DAYS = 5

_LOCK = threading.Lock()


def _path() -> Path:
    return state_path(HISTORY_FILE)


def _load(path: Path | None = None) -> dict[str, Any]:
    target = path or _path()
    try:
        raw = target.read_text(encoding="utf-8")
    except FileNotFoundError:
        return {"version": 1, "underliers": {}}
    except OSError:
        return {"version": 1, "underliers": {}}
    try:
        doc = json.loads(raw)
    except ValueError:
        # A corrupt file is quarantined, not silently overwritten on the next write.
        try:
            target.replace(target.with_suffix(".corrupt.json"))
        except OSError:
            pass
        return {"version": 1, "underliers": {}}
    if not isinstance(doc, dict) or not isinstance(doc.get("underliers"), dict):
        return {"version": 1, "underliers": {}}
    return doc


def _save(doc: dict[str, Any], path: Path | None = None) -> None:
    target = path or _path()
    tmp = target.with_suffix(".tmp")
    tmp.write_text(json.dumps(doc, separators=(",", ":")), encoding="utf-8")
    os.replace(tmp, target)


def strike_key(strike: float) -> str:
    return f"{float(strike):.4f}"


def _strike_map_to_store(strikes: dict[float, list[Any]]) -> dict[str, list[Any]]:
    return {strike_key(k): list(v) for k, v in strikes.items()}


def _store_to_strike_map(stored: dict[str, Any]) -> dict[float, list[Any]]:
    out: dict[float, list[Any]] = {}
    for key, vals in stored.items():
        try:
            out[float(key)] = list(vals)
        except (TypeError, ValueError):
            continue
    return out


def _prune(doc_u: dict[str, Any], now: datetime) -> None:
    days = doc_u.get("daily", {})
    cutoff_day = (now - timedelta(days=DAILY_RETENTION_DAYS)).date().isoformat()
    for d in [d for d in days if d < cutoff_day]:
        del days[d]
    intraday = doc_u.get("intraday", {})
    cutoff_intra = (now - timedelta(days=INTRADAY_RETENTION_DAYS)).date().isoformat()
    for key in [k for k in intraday if k.split("|", 1)[1] < cutoff_intra]:
        del intraday[key]


def record_snapshot(
    underlier: str,
    expiry: str,
    *,
    now: datetime,
    spot: float | None,
    atm_iv: float | None,
    strikes: dict[float, list[Any]],
    live: bool,
    day: str | None = None,
    path: Path | None = None,
) -> dict[str, bool]:
    """Persist one chain observation. Returns what was written.

    ``strikes`` maps strike to ``[call_oi, put_oi, call_last, put_last]``.
    ``day`` is the trading day the chain represents (its newest trade date);
    it defaults to the fetch day. The daily entry for that day is replaced by
    each newer observation (the last observation of the day is the close
    proxy). An intraday point is appended only for a live chain and only after
    the minimum gap.
    """
    if not strikes:
        return {"daily": False, "intraday": False}
    now = now.astimezone(timezone.utc)
    # The daily key is the trading day the chain describes (its newest trade
    # date). A stale chain fetched on a later day must not be filed under the
    # fetch day, or the IV history and build-up baseline would repeat old data.
    day = day or now.date().isoformat()
    ts = now.isoformat()
    with _LOCK:
        doc = _load(path)
        under = doc["underliers"].setdefault(underlier.upper(), {"daily": {}, "intraday": {}})
        before = json.dumps(doc, sort_keys=True, separators=(",", ":"))
        day_entry = under["daily"].setdefault(day, {"spot": None, "expiries": {}})
        if spot is not None:
            day_entry["spot"] = round(float(spot), 4)
        # ATM IV is kept per expiry: an IV history that mixed maturities would be wrong.
        new_exp = {
            "strikes": _strike_map_to_store(strikes),
            "atm_iv": round(float(atm_iv), 6) if atm_iv is not None else None,
        }
        old_exp = day_entry["expiries"].get(expiry)
        # Keep the stored timestamp when the data is unchanged, so an identical poll is a no-op.
        if old_exp is None or {k: old_exp.get(k) for k in new_exp} != new_exp:
            day_entry["expiries"][expiry] = {**new_exp, "ts": ts}

        intraday_written = False
        if live:
            # Intraday is keyed by the fetch day: it only ever holds live polls.
            key = f"{expiry}|{now.date().isoformat()}"
            points = under["intraday"].setdefault(key, [])
            last_ts = points[-1]["ts"] if points else None
            gap_ok = True
            if last_ts:
                try:
                    gap = (now - datetime.fromisoformat(last_ts)).total_seconds()
                    gap_ok = gap >= INTRADAY_MIN_GAP_S
                except ValueError:
                    gap_ok = True
            if gap_ok:
                points.append(
                    {
                        "ts": ts,
                        "spot": round(float(spot), 4) if spot is not None else None,
                        "strikes": _strike_map_to_store(strikes),
                    }
                )
                del points[:-INTRADAY_MAX_POINTS]
                intraday_written = True

        _prune(under, now)
        # The page polls every 30 s; rewrite the file only when something changed.
        if json.dumps(doc, sort_keys=True, separators=(",", ":")) != before:
            _save(doc, path)
    return {"daily": True, "intraday": intraday_written}


def daily_atm_iv(
    underlier: str, expiry: str, path: Path | None = None,
) -> list[tuple[str, float | None]]:
    """(date, ATM IV) pairs for ``expiry`` on every stored day that has it, oldest first."""
    days = _load(path)["underliers"].get(underlier.upper(), {}).get("daily", {})
    out: list[tuple[str, float | None]] = []
    for d in sorted(days):
        exp = days[d].get("expiries", {}).get(expiry)
        if exp is not None and exp.get("atm_iv") is not None:
            out.append((d, exp.get("atm_iv")))
    return out


def first_recorded_day(
    underlier: str, expiry: str | None = None, path: Path | None = None,
) -> str | None:
    """Earliest stored day for the underlier (or for one expiry when given)."""
    days = _load(path)["underliers"].get(underlier.upper(), {}).get("daily", {})
    candidates = [d for d, v in days.items() if expiry is None or expiry in v.get("expiries", {})]
    return min(candidates) if candidates else None


def prior_strikes(
    underlier: str, expiry: str, today: str, path: Path | None = None,
) -> tuple[str, dict[float, list[Any]]] | None:
    """The most recent stored strike map for ``expiry`` strictly before ``today``."""
    days = _load(path)["underliers"].get(underlier.upper(), {}).get("daily", {})
    for d in sorted(days, reverse=True):
        if d >= today:
            continue
        exp = days[d].get("expiries", {}).get(expiry)
        if exp and exp.get("strikes"):
            return d, _store_to_strike_map(exp["strikes"])
    return None


def intraday_points(
    underlier: str, expiry: str, day: str, path: Path | None = None,
) -> list[dict[str, Any]]:
    """Stored intraday observations for one expiry on one UTC day, oldest first."""
    doc = _load(path)
    raw = doc["underliers"].get(underlier.upper(), {}).get("intraday", {}).get(f"{expiry}|{day}", [])
    return [
        {"ts": p["ts"], "spot": p.get("spot"), "strikes": _store_to_strike_map(p.get("strikes", {}))}
        for p in raw
    ]
