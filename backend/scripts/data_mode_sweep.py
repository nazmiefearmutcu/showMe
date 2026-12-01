"""Data-mode honesty sweep over every registered function.

Two independent looks at each function:

* RUNTIME - the function is called with its manifest defaults through the same
  route the UI uses (``/api/fn/<CODE>``) inside :func:`showme.audit.offline.network_cut`
  (no outbound connection can succeed) and a throw-away SHOWME_HOME. The
  declared mode is read from ``metadata.data_mode`` / ``data.data_mode``.
* SOURCE - the handler source is classified as one of ``market-feed``,
  ``official-release``, ``local-store``, ``user-input`` or ``mixed`` from the
  imports and call sites it uses (a heuristic, reviewed by hand).

A function is FLAGGED when its ok-or-any response sets no ``data_mode`` and its
source is not a market feed: such a result reaches the pane chrome with only the
legacy ``data_state`` and can earn a ``LIVE`` pill it has not earned.

Run as ``python scripts/data_mode_sweep.py [--json out.json]``.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

_HERE = Path(__file__).resolve()
_BACKEND_DIR = _HERE.parents[1]
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

# Sandbox before any showme import reads SHOWME_HOME.
if not os.environ.get("SHOWME_HOME"):
    os.environ["SHOWME_HOME"] = tempfile.mkdtemp(prefix="showme-datamode-")

#: Source markers of a real market / exchange feed.
_MARKET_RE = re.compile(
    r"yfinance|DataRequest\(|DataKind\.|data_sources|get_provider|fetch_quote|fetch_history|"
    r"ccxt|binance|coingecko|stooq|alpha_?vantage|polygon|finnhub|tradingview|requests\.get|httpx\.|aiohttp",
    re.IGNORECASE,
)
#: Official publishers and releases.
_OFFICIAL_RE = re.compile(
    r"fred|oecd|imf|world ?bank|bls\b|ncses|census|eia\b|ecb|bis\.org|treasury|sec\.gov|edgar|"
    r"official|_fred_csv|fred_with_keyless_fallback",
    re.IGNORECASE,
)
#: Local stores on this machine (notes, files, docs, sheets, tracked orders).
_LOCAL_RE = re.compile(r"mark_local|_local_store|sqlite3|app_home\(|SHOWME_HOME|json_store|LocalStore", re.IGNORECASE)

#: Sanctioned modes that a function may declare when it is not a live feed.
NON_LIVE_MODES = frozenset({
    "modeled", "user_supplied", "user_input", "imported", "manual_input", "paper", "official",
    "reference", "cached_snapshot", "historical_replay", "futures_proxy_trend", "partial_live",
    "provider_unavailable", "not_configured", "explicit_unavailable", "unavailable", "no_fills",
    "no_live_source", "empty", "off", "delayed_reference", "reference_cross_rate_matrix",
})


def classify_source(text: str) -> str:
    """Classify a handler from its source text (heuristic)."""
    market = bool(_MARKET_RE.search(text))
    official = bool(_OFFICIAL_RE.search(text))
    local = bool(_LOCAL_RE.search(text))
    if local and not market:
        return "local-store"
    if market and official:
        return "mixed"
    if market:
        return "market-feed"
    if official:
        return "official-release"
    return "user-input"


def declared_mode(body: Any) -> str | None:
    """The data_mode a response declares, metadata first, then data."""
    if not isinstance(body, dict):
        return None
    for container in (body.get("metadata"), body.get("data")):
        if isinstance(container, dict):
            value = container.get("data_mode")
            if isinstance(value, str) and value:
                return value
    return None


def _probe_one(client: Any, code: str, budget: float) -> dict[str, Any]:
    import time

    t0 = time.perf_counter()
    try:
        resp = client.post(f"/api/fn/{code}", json={})
        status = resp.status_code
        try:
            body: Any = resp.json()
        except ValueError:
            body = resp.text[:300]
    except Exception as exc:  # noqa: BLE001 - recorded as a crash
        status, body = 599, f"{type(exc).__name__}: {exc}"
    seconds = time.perf_counter() - t0
    rec: dict[str, Any] = {"http_status": status, "seconds": round(seconds, 2), "budget": budget}
    if isinstance(body, dict):
        rec["status"] = body.get("status")
        rec["data_state"] = body.get("data_state")
        rec["data_mode"] = declared_mode(body)
        rec["reason"] = str(body.get("reason") or "")[:240]
    else:
        rec["status"] = None
        rec["data_state"] = None
        rec["data_mode"] = None
        rec["reason"] = str(body)[:240]
    return rec


def sweep(codes: set[str] | None = None, *, budget: float = 8.0, workers: int = 8) -> dict[str, Any]:
    """Call every (or the given) function offline and classify its source."""
    from concurrent.futures import ThreadPoolExecutor

    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from showme import server
    from showme.audit import gate, offline
    from showme.server_routes import AppDeps, function_index

    server.FUNCTION_TIMEOUT_SECONDS = budget
    sources, import_errors = gate.registry_sources()
    entries = [e for e in gate.catalog_entries() if not codes or str(e["code"]).upper() in codes]
    rows: dict[str, dict[str, Any]] = {}
    with offline.network_cut():
        app = FastAPI()
        function_index.register(app, AppDeps(boot_state={"engine_attached": True}))
        with TestClient(app) as client:
            def one(entry: dict[str, Any]) -> tuple[str, dict[str, Any]]:
                code = str(entry["code"]).upper()
                rec = _probe_one(client, code, budget)
                rec["category"] = str(entry.get("category") or "")
                src = sources.get(code)
                rec["handler"] = f"{src[1]}:{src[2]}" if src else None
                rec["source_class"] = classify_source(src[0]) if src else "unknown"
                return code, rec

            with ThreadPoolExecutor(max_workers=workers) as pool:
                for code, rec in pool.map(one, entries):
                    rows[code] = rec
    flagged = sorted(
        code for code, rec in rows.items()
        if rec["data_mode"] is None and rec["source_class"] != "market-feed"
    )
    unlabelled_live = sorted(
        code for code, rec in rows.items()
        if rec["data_mode"] is None and rec["source_class"] == "market-feed" and rec["status"] == "ok"
    )
    return {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "import_errors": import_errors,
        "functions": dict(sorted(rows.items())),
        "flagged": flagged,
        "market_feed_without_mode": unlabelled_live,
    }


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument("--json", default="", help="write the full report to this path")
    ap.add_argument("--codes", default="", help="comma-separated function codes")
    args = ap.parse_args(argv)
    codes = {c.strip().upper() for c in args.codes.split(",") if c.strip()} or None
    report = sweep(codes)
    if args.json:
        Path(args.json).write_text(json.dumps(report, indent=2, default=str), encoding="utf-8")
    for code in report["flagged"]:
        rec = report["functions"][code]
        print(f"FLAG {code:6} {rec['source_class']:16} status={rec['status']} state={rec['data_state']} "
              f"handler={rec['handler']}")
    print(f"flagged={len(report['flagged'])} market_feed_without_mode={len(report['market_feed_without_mode'])}"
          f" total={len(report['functions'])}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
