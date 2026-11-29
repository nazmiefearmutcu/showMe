"""PLDR — market pulse leader boards (largest S&P 500 names by market cap).

DATA PIPELINE:
  Universe: the bundled S&P 500 constituent snapshot (engine/reference/data/sp500.json).
  Quotes:   yfinance adapter batch (Yahoo v7 quote, keyless) returns market cap,
            listing venue (fullExchangeName), last price and day change per name.
  Ranking:  market cap, largest first. A name without a finite market cap or a
            finite price is never ranked and never shown as zero.

Honesty: boards are labelled by the universe they were ranked from. "NYSE" and
"Nasdaq" boards are rank orders within S&P 500 names listed there, not the
whole exchange. Missing provider data returns provider_unavailable with no rows.
"""

from __future__ import annotations

import asyncio
import json
import math
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument

_SP500_PATH = Path(__file__).resolve().parents[2] / "reference" / "data" / "sp500.json"
UNIVERSE_LABEL = "S&P 500 constituents (sp500.json snapshot)"
#: (board id, label, venue filter or None, how many rows)
BOARDS: tuple[tuple[str, str, str | None, int], ...] = (
    ("sp500", "S&P 500 top 20", None, 20),
    ("nyse", "NYSE-listed S&P 500 top 20", "NYSE", 20),
    ("nasdaq", "Nasdaq-listed S&P 500 top 10", "NASDAQ", 10),
)
# The ~500-name universe runs as ~3 sequential 250-name chunks, each allowed the
# adapter's 8 s request timeout. A shorter outer timeout would cancel the whole
# batch (and every partial chunk) and blank the boards.
_FETCH_TIMEOUT_SECONDS = 25.0


def _finite(value: Any) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    try:
        f = float(value)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def venue_of(full_exchange_name: Any) -> str | None:
    """Maps Yahoo's fullExchangeName onto NYSE, NASDAQ, or None (other venues)."""
    name = str(full_exchange_name or "").strip().upper()
    if not name:
        return None
    # Exact match: NYSE American, NYSE Arca and NYSE Texas are not the NYSE board.
    if name == "NYSE":
        return "NYSE"
    if name.startswith("NASDAQ"):
        return "NASDAQ"
    return None


def load_universe(path: Path = _SP500_PATH) -> list[str]:
    """Returns the bundled S&P 500 symbols (upper-cased, de-duplicated, order kept)."""
    payload = json.loads(path.read_text(encoding="utf-8"))
    seen: set[str] = set()
    out: list[str] = []
    for raw in payload.get("constituents") or []:
        sym = str(raw).strip().upper()
        if sym and sym not in seen:
            seen.add(sym)
            out.append(sym)
    return out


def normalize_row(symbol: str, raw: dict[str, Any]) -> dict[str, Any]:
    """One Yahoo v7 quote row to the board row; every missing value stays None."""
    as_of_epoch = _finite(raw.get("regularMarketTime"))
    as_of = (
        datetime.fromtimestamp(as_of_epoch, tz=timezone.utc).isoformat()
        if as_of_epoch is not None
        else None
    )
    name = raw.get("shortName") or raw.get("longName")
    return {
        "symbol": symbol,
        "name": str(name) if name else None,
        "venue": venue_of(raw.get("fullExchangeName")),
        "exchange": str(raw.get("fullExchangeName")) if raw.get("fullExchangeName") else None,
        "price": _finite(raw.get("regularMarketPrice")),
        "change_pct": _finite(raw.get("regularMarketChangePercent")),
        "market_cap": _finite(raw.get("marketCap")),
        "currency": str(raw.get("currency")) if raw.get("currency") else None,
        "as_of": as_of,
    }


def _rankable(row: dict[str, Any]) -> bool:
    cap = row.get("market_cap")
    return row.get("price") is not None and cap is not None and cap > 0


def _eligible(rows: list[dict[str, Any]], venue: str | None) -> list[dict[str, Any]]:
    return [r for r in rows if _rankable(r) and (venue is None or r.get("venue") == venue)]


def rank_board(rows: list[dict[str, Any]], venue: str | None, n: int) -> list[dict[str, Any]]:
    """Top ``n`` rows by market cap, optionally within one venue.

    Rows without a finite price or a finite positive market cap are excluded.
    """
    ranked = sorted(_eligible(rows, venue), key=lambda r: r["market_cap"], reverse=True)
    return ranked[: max(0, n)]


def build_payload(rows: list[dict[str, Any]], universe_size: int) -> dict[str, Any]:
    priced = [r for r in rows if r.get("price") is not None]
    capped = [r for r in rows if r.get("market_cap") is not None and r["market_cap"] > 0]
    as_ofs = [r["as_of"] for r in rows if r.get("as_of")]
    boards = {
        board_id: {
            "label": label,
            "venue": venue,
            "rows": rank_board(rows, venue, n),
            "eligible": len(_eligible(rows, venue)),
        }
        for board_id, label, venue, n in BOARDS
    }
    return {
        "status": "ok",
        "universe": UNIVERSE_LABEL,
        "universe_size": universe_size,
        "quoted": len(priced),
        "capped": len(capped),
        "as_of": max(as_ofs) if as_ofs else None,
        "boards": boards,
        "assumptions": {
            "ranking": "market cap, largest first",
            "quote_source": "yfinance v7 batch (keyless)",
        },
    }


@FunctionRegistry.register
class PulseLeadersFunction(BaseFunction):
    code = "PLDR"
    name = "Market Pulse Leaders"
    asset_classes = (AssetClass.EQUITY,)
    category = "equity"
    description = (
        "Largest S&P 500 names by market cap: overall top 20, NYSE-listed top 20 and "
        "Nasdaq-listed top 10. Unpriced or uncapped names are never ranked."
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        try:
            universe = load_universe()
        except (OSError, ValueError) as exc:
            return self._unavailable(f"S&P 500 constituent snapshot unreadable: {exc}")
        provider = self.deps.yfinance
        batch = getattr(provider, "fetch_refdata_batch", None) if provider is not None else None
        if not callable(batch):
            return self._unavailable("yfinance batch quotes are not configured")
        try:
            payload = await asyncio.wait_for(batch(universe), timeout=_FETCH_TIMEOUT_SECONDS)
        except Exception as exc:  # noqa: BLE001 — honest outage, never a fabricated board
            return self._unavailable(f"quote batch failed: {type(exc).__name__}")
        if not isinstance(payload, dict) or not payload:
            return self._unavailable("quote batch returned no rows")
        rows = [
            normalize_row(sym, payload[sym])
            for sym in universe
            if isinstance(payload.get(sym), dict)
        ]
        if not rows:
            return self._unavailable("quote batch returned no S&P 500 rows")
        data = build_payload(rows, universe_size=len(universe))
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data=data,
            sources=["yfinance"],
            metadata={"live": True, "data_mode": "delayed_reference"},
        )

    def _unavailable(self, reason: str) -> FunctionResult:
        return FunctionResult(
            code=self.code,
            instrument=None,
            data={
                "status": "provider_unavailable",
                "reason": reason,
                "universe": UNIVERSE_LABEL,
                "boards": {},
                "rows": [],
                "next_actions": ["Retry once the quote provider recovers."],
            },
            sources=["no_live_source"],
            metadata={"fallback": True},
        )


__all__ = [
    "PulseLeadersFunction",
    "build_payload",
    "load_universe",
    "normalize_row",
    "rank_board",
    "venue_of",
]
