"""Saved scan watches: a rule scan over a universe that the backend re-runs.

A watch is stored in ``runtime/scan_watches.json`` under the app home, so it
survives restarts and does not live in one browser. The AlertEngine runs every
due watch on its evaluation pass and logs only NEW matches (symbols that were not
matched at the previous run) to the same fire history the ALRT pane reads.

Rules the watch relies on:
  * The first run is a baseline: its matches are stored and not logged, so
    saving a scan does not flood the history with symbols that already matched.
  * A run whose providers returned nothing (``provider_unavailable`` or ``empty``)
    keeps the previous matches and fires nothing. Missing data is not "no match",
    and it is not "newly matched" either.
  * A failed run is recorded on the watch with its reason and waits for its
    own interval before retrying, so a dead provider is not hammered every pass.
"""

from __future__ import annotations

import json
import os
import threading
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any

from showme.app_paths import runtime_path

SCAN_WATCH_LOCK = threading.Lock()
MIN_INTERVAL_MINUTES = 5
DEFAULT_INTERVAL_MINUTES = 60
MAX_INTERVAL_MINUTES = 24 * 60
MAX_WATCHES = 20
WATCH_INTERVALS = ("1d", "1h")
# Time a single background pass may spend loading bars. A roster larger than what
# fits is continued on the next pass from ``cursor`` (see run_watch / fire_events),
# so a slow provider never discards the symbols already loaded.
WATCH_PASS_BUDGET_S = 100.0
_LOGIC = ("all", "any")
_NAME_MAX = 80


class ScanWatchError(ValueError):
    """Refused input or an unreadable store. The message is shown to the user."""


def _path():
    return runtime_path("scan_watches.json")


def _read_strict() -> list[dict[str, Any]]:
    """Rows of the store. A missing file is empty; an unreadable one raises, so a
    write can never replace the user's bytes with an empty list."""
    path = _path()
    if not path.exists():
        return []
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ScanWatchError(f"scan_watches.json is unreadable ({type(exc).__name__}); review {path}") from exc
    if not isinstance(raw, list):
        raise ScanWatchError(f"scan_watches.json has an unexpected shape; review {path}")
    return [row for row in raw if isinstance(row, dict)]


def _read_lenient() -> list[dict[str, Any]]:
    try:
        return _read_strict()
    except ScanWatchError:
        return []


def _write(rows: list[dict[str, Any]]) -> None:
    path = _path()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(rows, indent=2), encoding="utf-8")
    os.replace(tmp, path)


def _now_iso(now: datetime | None = None) -> str:
    return (now or datetime.now(timezone.utc)).astimezone(timezone.utc).isoformat()


def _parse_iso(value: Any) -> datetime | None:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _interval_minutes(raw: Any) -> int:
    if raw is None or raw == "":
        return DEFAULT_INTERVAL_MINUTES
    if isinstance(raw, bool):
        raise ScanWatchError("interval_minutes must be a whole number of minutes")
    try:
        value = int(raw)
    except (TypeError, ValueError) as exc:
        raise ScanWatchError("interval_minutes must be a whole number of minutes") from exc
    if float(raw) != float(value):
        raise ScanWatchError("interval_minutes must be a whole number of minutes")
    return min(MAX_INTERVAL_MINUTES, max(MIN_INTERVAL_MINUTES, value))


def _validated_model(kind: str, raw: Any) -> dict[str, Any]:
    """Validate one indicator or rule against the STRA models and return its JSON form."""
    from showme.strategies.spec import IndicatorRef, Rule

    model = IndicatorRef if kind == "indicator" else Rule
    try:
        return model.model_validate(raw).model_dump(mode="json")
    except Exception as exc:  # noqa: BLE001 - pydantic error text is shown to the user
        raise ScanWatchError(f"invalid {kind}: {str(exc).splitlines()[0] if str(exc) else type(exc).__name__}") from exc


def _check_indicator_ids(indicators: list[dict[str, Any]]) -> None:
    from showme.strategies.compute import computable_indicator_ids

    known = computable_indicator_ids()
    unknown = sorted({str(ind.get("id")) for ind in indicators if ind.get("id") not in known})
    if unknown:
        raise ScanWatchError("unknown indicator id(s): " + ", ".join(unknown))


def _universe_symbols(universe: str | None, symbols: list[str] | None) -> tuple[str | None, list[str]]:
    from showme.strategies.scan_rules import MAX_SYMBOLS, normalize_symbols

    if symbols:
        clean = normalize_symbols(symbols)
        if not clean:
            raise ScanWatchError("the symbol list has no valid symbols")
        if len(clean) > MAX_SYMBOLS:
            raise ScanWatchError(f"{len(clean)} symbols requested; a scan takes at most {MAX_SYMBOLS}")
        return None, clean
    if not universe:
        raise ScanWatchError("pass a universe or a symbol list")
    from showme.scanner import resolve_universe

    members = resolve_universe(universe)
    if members is None:
        raise ScanWatchError(f"unknown universe {universe!r}")
    from showme.strategies.scan_rules import MAX_UNIVERSE_SYMBOLS

    clean = normalize_symbols(members)
    if len(clean) > MAX_UNIVERSE_SYMBOLS:
        raise ScanWatchError(
            f"universe {universe} has {len(clean)} symbols; a watch scans at most {MAX_UNIVERSE_SYMBOLS}"
        )
    return universe, clean


def public_view(row: dict[str, Any], now: datetime | None = None) -> dict[str, Any]:
    """The watch as the pane shows it, with the next run time computed from its own interval."""
    last = _parse_iso(row.get("last_run_at"))
    minutes = int(row.get("interval_minutes") or DEFAULT_INTERVAL_MINUTES)
    next_run = (last + timedelta(minutes=minutes)).isoformat() if last else None
    out = dict(row)
    out["next_run_at"] = next_run
    out["armed"] = bool(row.get("enabled"))
    return out


def list_watches() -> list[dict[str, Any]]:
    return [public_view(row) for row in _read_lenient()]


def create_watch(payload: dict[str, Any], now: datetime | None = None) -> dict[str, Any]:
    """Validate and store a watch. Raises ScanWatchError with the reason on refusal."""
    name = str(payload.get("name") or "").strip()[:_NAME_MAX] or "Scan"
    interval = str(payload.get("interval") or "1d").strip()
    if interval not in WATCH_INTERVALS:
        raise ScanWatchError(f"interval must be one of {', '.join(WATCH_INTERVALS)}")
    logic = str(payload.get("logic") or "all").strip().lower()
    if logic not in _LOGIC:
        raise ScanWatchError("logic must be all or any")
    raw_indicators = payload.get("indicators")
    raw_rules = payload.get("rules")
    if not isinstance(raw_indicators, list) or not 1 <= len(raw_indicators) <= 12:
        raise ScanWatchError("pass 1 to 12 indicators")
    if not isinstance(raw_rules, list) or not 1 <= len(raw_rules) <= 12:
        raise ScanWatchError("pass 1 to 12 rules")
    indicators = [_validated_model("indicator", item) for item in raw_indicators]
    _check_indicator_ids(indicators)
    rules = [_validated_model("rule", item) for item in raw_rules]
    universe_raw = payload.get("universe")
    symbols_raw = payload.get("symbols")
    universe, symbols = _universe_symbols(
        str(universe_raw).strip() if universe_raw else None,
        [str(s) for s in symbols_raw] if isinstance(symbols_raw, list) else None,
    )
    minutes = _interval_minutes(payload.get("interval_minutes"))
    with SCAN_WATCH_LOCK:
        rows = _read_strict()
        if len(rows) >= MAX_WATCHES:
            raise ScanWatchError(f"at most {MAX_WATCHES} scan watches can be stored; delete one first")
        row = {
            "id": "scanw-" + uuid.uuid4().hex[:10],
            "name": name,
            "universe": universe,
            "symbols": symbols,
            "interval": interval,
            "indicators": indicators,
            "rules": rules,
            "logic": logic,
            "interval_minutes": minutes,
            "enabled": True,
            "created_at": _now_iso(now),
            "last_run_at": None,
            "last_error": None,
            "last_error_at": None,
            "last_status": None,
            "last_as_of": None,
            "last_sources": [],
            "last_failures": 0,
            "matched": [],
            "cursor": 0,
            "covered": [],
            "baseline_done": False,
            "last_coverage": None,
        }
        rows.insert(0, row)
        _write(rows)
    return public_view(row)


def _update(watch_id: str, changes: dict[str, Any]) -> dict[str, Any] | None:
    with SCAN_WATCH_LOCK:
        rows = _read_lenient()
        target = None
        for row in rows:
            if row.get("id") == watch_id:
                row.update(changes)
                target = row
                break
        if target is not None:
            _write(rows)
        return public_view(target) if target is not None else None


def set_enabled(watch_id: str, enabled: bool) -> dict[str, Any] | None:
    with SCAN_WATCH_LOCK:
        rows = _read_strict()
        target = next((r for r in rows if r.get("id") == watch_id), None)
        if target is None:
            return None
        target["enabled"] = bool(enabled)
        _write(rows)
        return public_view(target)


def delete_watch(watch_id: str) -> bool:
    with SCAN_WATCH_LOCK:
        rows = _read_strict()
        kept = [r for r in rows if r.get("id") != watch_id]
        if len(kept) == len(rows):
            return False
        _write(kept)
        return True


def due_watches(now: datetime) -> list[dict[str, Any]]:
    """Enabled watches whose own interval has passed (or that never ran)."""
    due: list[dict[str, Any]] = []
    for row in _read_lenient():
        if not row.get("enabled"):
            continue
        last = _parse_iso(row.get("last_run_at"))
        minutes = int(row.get("interval_minutes") or DEFAULT_INTERVAL_MINUTES)
        if last is None or now - last >= timedelta(minutes=minutes):
            due.append(row)
    return due


async def run_watch(watch: dict[str, Any], now: datetime | None = None) -> dict[str, Any]:
    """Run the rule scan for one stored watch and return the scan envelope."""
    from showme.scanner import resolve_universe
    from showme.strategies.scan_rules import normalize_symbols, scan_envelope, scan_symbols
    from showme.strategies.spec import IndicatorRef, Rule

    symbols = list(watch.get("symbols") or [])
    if not symbols and watch.get("universe"):
        symbols = normalize_symbols(resolve_universe(str(watch["universe"])) or [])
    if not symbols:
        raise ScanWatchError("the watch has no symbols to scan")
    indicators = [IndicatorRef.model_validate(x) for x in watch.get("indicators") or []]
    rules = [Rule.model_validate(x) for x in watch.get("rules") or []]
    cursor = int(watch.get("cursor") or 0) % len(symbols)
    ordered = symbols[cursor:] + symbols[:cursor]
    summary = await scan_symbols(
        ordered,
        interval=str(watch.get("interval") or "1d"),
        indicators=indicators,
        rules=rules,
        logic=str(watch.get("logic") or "all"),
        budget_s=WATCH_PASS_BUDGET_S,
    )
    return scan_envelope(
        universe=watch.get("universe"),
        interval=str(watch.get("interval") or "1d"),
        logic=str(watch.get("logic") or "all"),
        rules=rules,
        summary=summary,
    )


def record_failure(watch_id: str, now: datetime, reason: str) -> None:
    """Store a failed run. ``last_run_at`` moves so the watch waits its interval."""
    _update(watch_id, {
        "last_run_at": _now_iso(now),
        "last_error": reason,
        "last_error_at": _now_iso(now),
    })


def fire_events(watch: dict[str, Any], envelope: dict[str, Any], now: datetime) -> list[dict[str, Any]]:
    """Record the run and return the fire events for symbols that newly matched.

    Stores the run on the watch in every case except when the providers gave no
    usable data, in which case the previous matches are kept untouched.
    """
    status = str(envelope.get("status") or "")
    if status in ("provider_unavailable", "empty"):
        _update(watch["id"], {
            "last_run_at": _now_iso(now),
            "last_error": str(envelope.get("source_note") or "no usable bars for this run"),
            "last_error_at": _now_iso(now),
            "last_status": status,
        })
        return []
    matches = [m for m in envelope.get("matches") or [] if isinstance(m, dict) and m.get("symbol")]
    all_symbols = [str(x) for x in watch.get("symbols") or []]
    unreached = {str(x) for x in envelope.get("unreached") or []}
    failed = {str(f.get("symbol")) for f in envelope.get("failures") or [] if isinstance(f, dict)}
    matched_now = [str(m["symbol"]) for m in matches]
    matched_set = set(matched_now)
    previous_matched = [str(x) for x in watch.get("matched") or []]
    # A symbol that was not evaluated this pass (not reached, or no bars) keeps its
    # previous state: missing data is neither a new match nor a cleared one.
    held = [sym for sym in previous_matched if sym in (unreached | failed) and sym not in matched_set]
    previous = set(previous_matched)
    # The first COMPLETE sweep of the roster is the baseline: its matches are stored, not logged.
    was_baselined = bool(watch.get("baseline_done"))
    covered = set(str(x) for x in watch.get("covered") or []) | (set(all_symbols) - unreached)
    baselined = was_baselined or (bool(all_symbols) and set(all_symbols) <= covered)
    newly = [] if not was_baselined else [m for m in matches if str(m["symbol"]) not in previous]
    resume_from = envelope.get("resume_from")
    cursor = all_symbols.index(str(resume_from)) if resume_from in all_symbols else 0
    if all_symbols and resume_from is not None and len(unreached) >= len(all_symbols):
        # Nothing was reached inside this window, so the pass would resume at the same symbols
        # forever. Move one chunk on; the skipped block is tried again when the roster wraps.
        from showme.strategies import scan_rules

        step = int(scan_rules.SCAN_CHUNK_SIZE)
        cursor = (int(watch.get("cursor") or 0) % len(all_symbols) + step) % len(all_symbols)
    _update(watch["id"], {
        "baseline_done": baselined,
        "covered": [] if baselined else sorted(covered),
        "cursor": cursor,
        "last_coverage": {
            "requested": len(all_symbols),
            "reached": len(all_symbols) - len(unreached),
            "scanned": int(envelope.get("scanned") or 0),
            "baseline_done": baselined,
        },
        "last_run_at": _now_iso(now),
        "last_error": None,
        "last_error_at": None,
        "last_status": status,
        "last_as_of": envelope.get("as_of"),
        "last_sources": list(envelope.get("sources") or []),
        "last_failures": len(envelope.get("failures") or []),
        "matched": matched_now + held,
    })
    if not newly:
        return []
    symbols = [str(m["symbol"]) for m in newly]
    return [{
        "ts": _now_iso(now),
        "alert_id": f"scan:{watch['id']}",
        "condition": f"SCAN {watch.get('name') or 'scan'}: {', '.join(symbols)}",
        "actions": ["notify"],
        "context": {
            "source": "scan_watch",
            "watch_id": watch["id"],
            "name": watch.get("name"),
            "universe": watch.get("universe"),
            "interval": watch.get("interval"),
            "logic": watch.get("logic"),
            "rules": envelope.get("rules") or [],
            "new_matches": [
                {
                    "symbol": m["symbol"],
                    "matched_rules": m.get("matched_rules") or [],
                    "values": m.get("values") or {},
                    "as_of": m.get("as_of"),
                }
                for m in newly
            ],
            "as_of": envelope.get("as_of"),
            "sources": envelope.get("sources") or [],
            "partial": status == "partial",
            "failures": len(envelope.get("failures") or []),
        },
    }]
