"""Agent runtime: best-symbol ranker + per-function routing helpers.

Extracted from ``showme.server`` so the orchestration module stays under
1,300 lines (PY-LINT-03 / ARCH-07). The functions are still re-exported
from ``showme.server`` for back-compat with existing callers and the
test suite.
"""
from __future__ import annotations

import asyncio
import logging
import math
import time
from datetime import datetime, timedelta, timezone
from typing import Any

from showme.crypto_aliases import compact_symbol, resolve_crypto_symbol_alias
from showme.function_contracts import normalize_function_contract
from showme.server_routes._models import FunctionIndexEntry

LOG = logging.getLogger("showme.server.agent_runtime")


def _load_function_index() -> list[FunctionIndexEntry]:
    from showme.server import _load_function_index as impl

    return impl()


def _safe_import(name: str) -> Any | None:
    from showme.server import _safe_import as impl

    return impl(name)


def default_asset_class_name(symbol: str | None, requested: Any = None) -> str:
    from showme.server import default_asset_class_name as impl

    return impl(symbol, requested)


async def _execute_showme_function(code: str, params: dict[str, Any]) -> Any:
    from showme.server import _execute_showme_function as impl

    return await impl(code, params)


def _days_from_range(value: Any) -> int | None:
    from showme.server import _days_from_range as impl

    return impl(value)


def fallback_function_payload(
    code: str,
    params: dict[str, Any],
    reason: str,
    exception_type: str = "provider_unavailable",
) -> dict[str, Any]:
    from showme.server import fallback_function_payload as impl

    return impl(code, params, reason, exception_type)


def sanitize_function_payload(code: str, params: dict[str, Any], payload: Any) -> Any:
    from showme.server import sanitize_function_payload as impl

    return impl(code, params, payload)


def json_safe(value: Any) -> Any:
    from showme.server import json_safe as impl

    return impl(value)


AGENT_DEFAULT_CANDIDATES = (
    {"symbol": "BTCUSDT", "asset_class": "CRYPTO"},
    {"symbol": "ETHUSDT", "asset_class": "CRYPTO"},
    {"symbol": "SOLUSDT", "asset_class": "CRYPTO"},
    {"symbol": "AAPL", "asset_class": "EQUITY"},
    {"symbol": "MSFT", "asset_class": "EQUITY"},
    {"symbol": "NVDA", "asset_class": "EQUITY"},
    {"symbol": "EURUSD", "asset_class": "FX"},
    {"symbol": "GC=F", "asset_class": "COMMODITY"},
)

AGENT_POSITIVE_TERMS = (
    "score",
    "confidence",
    "accuracy",
    "sharpe",
    "return",
    "alpha",
    "upside",
    "growth",
    "momentum",
    "yield",
    "profit",
    "pnl",
    "bullish",
    "buy",
    "positive",
)
AGENT_NEGATIVE_TERMS = (
    "risk",
    "drawdown",
    "volatility",
    "var",
    "loss",
    "downside",
    "debt",
    "cost",
    "fee",
    "spread",
    "bearish",
    "sell",
    "negative",
)
AGENT_IGNORE_TERMS = (
    "date",
    "time",
    "timestamp",
    "height",
    "count",
    "samples",
    "limit",
    "volume",
    "price",
    "open",
    "high",
    "low",
    "close",
    "spot",
    "strike",
    "qty",
    "quantity",
    "shares",
    "marketcap",
    "market_cap",
    "avgcost",
    "costbasis",
    "basis",
    "fairvalue",
)
AGENT_LOCAL_SIGNAL_CODES = {
    "BMTX",
    "BTFW",
    "BTUNE",
    "CN",
    "MOSS",
    "NALRT",
    "NI",
    "PVAR",
}
# PORT_OPT optimises a portfolio universe. A single agent candidate is not one,
# so the agent never executes it and never derives optimum-like numbers for it.
AGENT_PORT_OPT_NOT_APPLICABLE_REASON = (
    "PORT_OPT optimises the weights of a portfolio universe, so it has no result for one "
    "candidate symbol. It is not run per candidate and adds no signal to the ranking."
)
# These need measured return history. A local probe cannot supply it, so they
# get the explicit missing-data state instead of profile-derived numbers.
AGENT_UNMEASURED_PROBE_CODES = frozenset({"MLSIG", "RPAR"})
AGENT_UNMEASURED_PROBE_REASON = (
    "agent probe has no measured return history for this function; no accuracy, Sharpe, "
    "importance, score or signal is invented. Run it with live inputs to measure it."
)
AGENT_EXCLUDED_FUNCTIONS = [
    {"code": "AGENT", "reason": "self-referential native ranker pane"},
    {"code": "ASK", "reason": "natural-language orchestration pane, not a symbol scoring function"},
    {"code": "HOME", "reason": "shell welcome/inventory pane"},
]
AGENT_LOCAL_SIGNAL_PROFILES = {
    "CRYPTO": ("momentum_onchain_proxy", 0.56, 0.42),
    "EQUITY": ("quality_momentum_proxy", 0.54, 0.36),
    "ETF": ("trend_volatility_proxy", 0.53, 0.31),
    "FX": ("carry_momentum_proxy", 0.52, 0.24),
    "COMMODITY": ("curve_momentum_proxy", 0.53, 0.28),
    "INDEX": ("macro_trend_proxy", 0.55, 0.33),
}


def _csrc_default_universe() -> list[str]:
    """Full curated commodity complex for the CSRC route default.

    Imported from the screen handler so the routed default and the pane's
    reference universe cannot drift apart; the literal fallback only fires
    if the engine package is unavailable at import time. (The old routed
    default was a 6-symbol list — every CSRC call without an explicit
    ``universe`` was silently restricted to it.)
    """
    try:
        from showme.engine.functions.screen._funcs import _commodity_reference_symbols

        symbols = _commodity_reference_symbols()
        if symbols:
            return symbols
    except Exception:  # noqa: BLE001
        pass
    return [
        "CL=F", "BZ=F", "NG=F", "RB=F", "HO=F",
        "GC=F", "SI=F", "HG=F", "PL=F", "PA=F", "ALI=F", "LTH=F", "UX=F",
        "ZC=F", "ZW=F", "KE=F", "ZS=F", "ZM=F", "ZL=F", "ZO=F",
        "KC=F", "SB=F", "CC=F", "CT=F", "OJ=F",
        "LE=F", "HE=F", "GF=F", "DY=F",
    ]


def _parse_agent_candidates(raw: Any) -> list[dict[str, str]]:
    if raw is None or raw == "":
        raw = list(AGENT_DEFAULT_CANDIDATES)
    if isinstance(raw, str):
        raw = [
            part.strip()
            for part in raw.replace(";", ",").replace("\n", ",").split(",")
            if part.strip()
        ]
    if not isinstance(raw, list):
        raw = list(AGENT_DEFAULT_CANDIDATES)
    out: list[dict[str, str]] = []
    seen: set[str] = set()
    for item in raw:
        if isinstance(item, str):
            symbol = _canonical_route_symbol(item)
            asset_class = default_asset_class_name(symbol)
        elif isinstance(item, dict):
            symbol = _canonical_route_symbol(item.get("symbol") or item.get("ticker"), item.get("asset_class"))
            asset_class = default_asset_class_name(symbol, item.get("asset_class"))
        else:
            continue
        if not symbol or symbol in seen:
            continue
        seen.add(symbol)
        out.append({"symbol": symbol, "asset_class": asset_class})
    return out or list(AGENT_DEFAULT_CANDIDATES)


def _agent_profile(symbol: str, asset_class: str) -> dict[str, Any]:
    if asset_class == "CRYPTO":
        peers = [symbol, "ETHUSDT", "SOLUSDT"]
        universe = [symbol, "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT"]
        return {
            "news_query": "bitcoin cryptocurrency",
            "peer_symbols": list(dict.fromkeys(peers)),
            "bql_symbol": "BTC-USD" if symbol == "BTCUSDT" else symbol,
            "isin_query": symbol,
            "exchange": "BINANCE",
            "universe": list(dict.fromkeys(universe)),
            "targets": {symbol: 0.6, "ETHUSDT": 0.4},
        }
    if asset_class == "FX":
        peers = [symbol, "GBPUSD=X", "USDJPY=X"]
        universe = [symbol, "GBPUSD=X", "USDJPY=X", "AUDUSD=X", "USDCAD=X"]
        return {
            "news_query": "foreign exchange rates",
            "peer_symbols": list(dict.fromkeys(peers)),
            "bql_symbol": f"{symbol}=X" if not symbol.endswith("=X") else symbol,
            "isin_query": symbol,
            "exchange": "FX",
            "universe": list(dict.fromkeys(universe)),
            "targets": {symbol: 0.5, "GBPUSD=X": 0.3, "USDJPY=X": 0.2},
        }
    if asset_class == "COMMODITY":
        peers = [symbol, "SI=F", "CL=F"]
        universe = [symbol, "SI=F", "CL=F", "BZ=F", "NG=F"]
        return {
            "news_query": "commodity futures",
            "peer_symbols": list(dict.fromkeys(peers)),
            "bql_symbol": symbol,
            "isin_query": symbol,
            "exchange": "COMEX",
            "universe": list(dict.fromkeys(universe)),
            "targets": {symbol: 0.5, "SI=F": 0.25, "CL=F": 0.25},
        }
    peers = [symbol, "MSFT", "GOOGL"]
    universe = [symbol, "MSFT", "GOOGL", "NVDA", "TSLA"]
    return {
        "news_query": f"{symbol} stock",
        "peer_symbols": list(dict.fromkeys(peers)),
        "bql_symbol": symbol,
        "isin_query": symbol,
        "exchange": "NASDAQ",
        "universe": list(dict.fromkeys(universe)),
        "targets": {symbol: 0.5, "MSFT": 0.3, "GOOGL": 0.2},
    }


def _agent_probe_base(entry: FunctionIndexEntry, candidate: dict[str, str]) -> dict[str, Any]:
    """Generic agent-probe values for any function.

    The agent probes many functions cheaply, so its profile asks for a small
    result (limit 6), a short window (days 120 / range 3M), a 3 s fetch
    budget, the symbol's peer group and a news query. These are probe
    conveniences, not a caller's choice: the /api/fn route drops the
    window, size and text keys (_PROBE_ONLY_KEYS) so a function's own
    defaults apply.
    """
    symbol = candidate["symbol"]
    asset_class = candidate["asset_class"]
    profile = _agent_profile(symbol, asset_class)
    category = entry.category.lower()
    params: dict[str, Any] = {
        "symbol": symbol,
        "asset_class": asset_class,
        "limit": 6,
        "days": 120,
        "range": "3M",
        "interval": "1d",
        "query": profile["news_query"],
        "topic": symbol,
        "symbols": profile["peer_symbols"],
        "live": True,
        "timeout": 3,
        "quote_timeout": 3,
        "news_timeout": 3,
        "sec_timeout": 3,
        "yfinance_timeout": 3,
        "finnhub_timeout": 3,
        "fred_timeout": 3,
        "damodaran_timeout": 3,
    }
    # News pipelines fan out across a dozen RSS feeds and routinely need 6-9s
    # of wall clock. The generic 3s routing budget truncated every routed news
    # call into an empty "rss: timed out after 3.0s" delivery (Welcome
    # newsflow, BRIEF, NI, ...). Give the news category its own budget that
    # still sits safely under FUNCTION_TIMEOUT_SECONDS (14s); an explicit
    # caller timeout/news_timeout still wins because ``merged`` updates the
    # defaults after this point. (MEET is intentionally excluded here: its
    # branch below pops the generic timeout defaults so its in-code 8 s
    # budget applies, and its symbol fan-out runs concurrently.)
    if category == "news":
        params["timeout"] = 10
        params["news_timeout"] = 10
    return params


def _agent_code_params(
    entry: FunctionIndexEntry, candidate: dict[str, str]
) -> tuple[dict[str, Any], set[str]]:
    """Per-code probe defaults: (values to set, generic keys to remove)."""
    symbol = candidate["symbol"]
    asset_class = candidate["asset_class"]
    profile = _agent_profile(symbol, asset_class)
    code = entry.code.upper()
    category = entry.category.lower()
    values: dict[str, Any] = {}
    drop: set[str] = set()
    if code == "BQL":
        values["query"] = (
            f"get(close, volume) for(['{profile['bql_symbol']}']) "
            "with(period='3mo', interval='1d') by(date)"
        )
    elif code == "EQS":
        values.update({"query": "marketCap > 0", "universe": profile["universe"]})
    elif code == "FTS":
        values.update({"query": profile["news_query"], "form_type": "8-K"})
    elif code == "FLDS":
        values["query"] = "price"
    elif code == "ISIN":
        values["query"] = profile["isin_query"]
    elif code in {"NSE", "NI", "TOP"}:
        values.update({"query": profile["news_query"], "limit": 6})
    elif code == "CN":
        values["limit"] = 6
    elif code == "TSAR":
        values.update({"query": "revenue", "limit": 6})
    elif code == "TRQA":
        values["questions"] = ["What changed?", "What are the risks?"]
    elif code == "TRDH":
        values["exchange"] = profile["exchange"]
    elif code == "ICX":
        values["index"] = "SPX"
    elif code == "CSRC":
        values.update({"query": 'sector = "Energy"', "universe": _csrc_default_universe()})
    elif code == "FSRC":
        # FSRC#2: no injected 10-name universe. The handler scans its full fund
        # table; a caller universe still narrows it.
        values.update({"query": "expenseRatio < 0.01"})
    elif code == "SRCH":
        # Full reference-curve universe (session-17 expansion: complete US
        # nominal curve + TIPS 5/10/30 + foreign 2Y & 10Y). The pane sends its
        # own query (default MATCH_ALL "yield >= 0") but no universe, so this
        # routed default used to silently pin the view to the old 8 tenors.
        values.update({
            "query": "yield >= 4 AND duration <= 10",
            "universe": [
                "US3M", "US6M", "US1Y", "US2Y", "US3Y", "US5Y", "US7Y",
                "US10Y", "US20Y", "US30Y",
                "USTIPS5Y", "USTIPS10Y", "USTIPS30Y",
                "DE2Y", "DE10Y", "FR2Y", "FR10Y", "IT2Y", "IT10Y",
                "ES2Y", "ES10Y", "GB2Y", "GB10Y", "JP2Y", "JP10Y",
            ],
        })
    elif code == "MICRO":
        values.update({"exchange": profile["exchange"], "interval": "1m"})
    elif code == "FRH":
        values["exchange"] = profile["exchange"]
    elif code == "SAT":
        # No routed bbox: a fixed box here overrode every AOI preset (the pane
        # sends ``aoi``), so each selection rendered San Francisco. The AOI
        # preset in sat.py drives the bbox unless the caller sends its own.
        today = datetime.now(timezone.utc).date()
        values.update({
            "days": 7,
            "date_from": (today - timedelta(days=7)).isoformat(),
            "date_to": today.isoformat(),
        })
    elif code in {"CDE", "ALRT", "LOTS"}:
        values["action"] = "list"
    elif code == "POLY":
        # POLY's `query` is a strict AND-token topic filter over Polymarket
        # questions, not a news query. The routed crypto-news default
        # ("bitcoin cryptocurrency") matched zero markets, so the pane showed
        # "0 markets / cached_snapshot" on every browse. Drop the generic
        # default so POLY lists top open markets by volume; a caller-supplied
        # `query` is re-merged after this point and still narrows the search.
        # The generic fetch defaults are dropped for the same reason: the
        # 3s timeout undercut the Gamma fetch and limit=6 starved the pane
        # (its own default is 25 markets).
        drop.add("query")
        drop.add("limit")
        drop.add("timeout")
    elif code == "WHAL":
        # WHAL chooses its own intraday Yahoo interval (1m/5m) and its public
        # HTTP budget (SEC tickers ~800 KB + Yahoo + filings). The generic
        # agent defaults ("interval": "1d" / "timeout": 3) collapsed the
        # equity flow to a single daily aggregate and undercut the SEC/Yahoo
        # fetches. Let WHAL's own defaults apply; explicit caller values are
        # re-merged afterwards.
        drop.add("interval")
        drop.add("timeout")
    elif code == "PEOP":
        values["query"] = "Satoshi Nakamoto" if asset_class == "CRYPTO" else symbol
    elif code == "MEET":
        # MEET is the world-events tracker: `query` is a TEXT FILTER over event
        # titles. The routed generic news query ("bitcoin cryptocurrency")
        # filtered every event away (live symptom: "0 rows but 11 alerts"),
        # and the 3s / limit=6 generic fetch defaults starved the calendar.
        # Drop the generic defaults; explicit caller params re-merge after
        # this point.
        drop.add("query")
        drop.add("limit")
        drop.add("timeout")
        drop.add("news_timeout")
        drop.add("quote_timeout")
    elif code == "BTFW":
        # BTFW#1: no injected 120-day window. Walk-forward folds on three months
        # of bars give a headline Sharpe from a handful of trades; the handler
        # default lookback applies unless the caller sends days.
        values.update({"strategy": "sma_crossover"})
    elif code == "BMTX":
        # BMTX#5: send an explicit bounded window. The handler default (3 years of
        # daily bars) costs more than the live budget on a universe, so it would
        # always time out. oos_windows reports the test-slice size this yields.
        values.update({"strategies": ["sma_crossover", "rsi_meanrev", "buy_and_hold"], "days": 120})
    elif code == "MLSIG":
        values.update({"horizon": 1, "days": 365})
    elif code == "BTUNE":
        values.update({"strategy": "sma_crossover", "days": 120})
    elif code == "DCFS":
        # DCFS#3/#4: no injected 3x2 grid. It ignored the caller WACC and growth
        # and broke the 5x5 contract; the handler builds the grid around the
        # effective inputs.
        pass
    elif code == "DCF":
        values.update({"growth_high": 0.08, "growth_terminal": 0.025})
    elif code == "DDM":
        # No required_return here: a router-injected constant (was 0.08) made
        # DDM value at a silent rate and skip the WACC model (WACC policy, T10).
        # No growth_rate either (DDM#4): the handler and manifest own it.
        pass
    elif code == "WACC":
        # wc1-g34 WACC#3: no erp here. A router-injected 0.05 bypassed the
        # Damodaran lookup and reached the output with no source label.
        values.update({"beta_timeout": 2})
    elif code == "REBA":
        values["targets"] = profile["targets"]
    elif code == "SECF":
        values.update({"query": "technology"})
    elif code == "GREEKS":
        # No injected demo book or contract: strike, expiry, quantity and type
        # are the position itself, so an empty book is the honest
        # input_required state (T10 offline audit, placeholder_value). Caller
        # positions arrive later via defaults.update(merged) and still win.
        drop.add("positions")
    elif category == "portfolio":
        # The base profile already carries the peer group for portfolio
        # probes; the /api/fn route drops it (a peer list is not a book).
        pass
    return values, drop


def _agent_function_params(entry: FunctionIndexEntry, candidate: dict[str, str]) -> dict[str, Any]:
    params = _agent_probe_base(entry, candidate)
    values, drop = _agent_code_params(entry, candidate)
    for key in drop:
        params.pop(key, None)
    params.update(values)
    return params


def _function_entry_for_code(code: str) -> FunctionIndexEntry:
    upper = code.upper()
    for entry in _load_function_index():
        if entry.code.upper() == upper:
            return entry
    return FunctionIndexEntry(code=upper, name=upper, category="misc")


SYMBOL_ROUTE_CODES = {
    "ANR",
    "BETA",
    "CACT",
    "CN",
    "DARK",
    "DCF",
    "DCFS",
    "DDM",
    "DES",
    "DPF",
    "DVD",
    "EE",
    "EVTS",
    "ESG",
    "FA",
    "FORM4",
    "FRD",
    "FTS",
    "FXFC",
    "FXH",
    "FXIP",
    "GEX",
    "GP",
    "HDS",
    "HFS",
    "HP",
    "HVT",
    "IVOL",
    "LITM",
    "MICRO",
    "MLSIG",
    "NALRT",
    "OMON",
    "OVDV",
    "PIB",
    "REGM",
    "RV",
    "SPLC",
    "SOSC",
    "TECH",
    "TRAN",
    "WACC",
    "YAS",
    "BTFW",
    "BTUNE",
    "PORT_WHATIF",
    "PSC",
    "TRA",
    "BBGT",
    "EMSX",
    "FXGO",
    "TSOX",
}
SYMBOL_ROUTE_CATEGORIES = {"chart", "equity"}
STANDALONE_DERIVATIVES = {"OVME", "OSA"}


def _route_uses_symbol(entry: FunctionIndexEntry) -> bool:
    return (
        entry.code.upper() in SYMBOL_ROUTE_CODES
        or entry.category.lower() in SYMBOL_ROUTE_CATEGORIES
    )


def _standalone_function_defaults(code: str) -> dict[str, Any]:
    upper = code.upper()
    if upper == "OVME":
        # Only the contract type is defaulted. Spot, strike, expiry and vol
        # are the option itself: a route must not price a made-up contract
        # (OVME returns needs_input when they are absent).
        return {"type": "CALL"}
    # OSA: no injected spot or template legs (T10). The pane / caller supplies
    # them; with none, the function returns an explicit needs_input state.
    return {}


def _default_route_symbol(entry: FunctionIndexEntry) -> str:
    code = entry.code.upper()
    category = entry.category.lower()
    classes = [str(item).upper() for item in (entry.asset_classes or [])]
    if code == "FXGO" or "FX" in classes or category == "fx":
        return "EURUSD"
    if code == "TSOX" or "BOND" in classes or category == "bond":
        return "US10Y"
    if "COMMODITY" in classes or category == "commodity":
        return "GC=F"
    if "CRYPTO" in classes:
        return "BTCUSDT"
    if "EQUITY" in classes or code in {"EVTS", "SOSC", "TRAN", "TRA", "EMSX", "BBGT"}:
        return "AAPL"
    if "ETF" in classes:
        return "SPY"
    return "BTCUSDT"


def _function_usage(
    code: str,
    name: str,
    category: str,
    description: str,
    asset_classes: list[str],
) -> dict[str, Any]:
    upper = code.upper()
    classes = [item.upper() for item in asset_classes]
    symbol_required = upper in SYMBOL_ROUTE_CODES or category.lower() in SYMBOL_ROUTE_CATEGORIES
    if upper in STANDALONE_DERIVATIVES:
        symbol_required = False
    scope = "symbol" if symbol_required else ("portfolio" if category.lower() == "portfolio" else "global")
    if upper == "OVME":
        return {
            "purpose": "Black-Scholes option value and Greeks for one option contract.",
            "scope": "model",
            "inputs": ["spot", "strike", "years_to_expiry", "vol", "rate", "type"],
            "steps": [
                "Use the visible option controls to set spot, strike, expiry in years, volatility, rate, and CALL/PUT type.",
                "Run to read price, delta, gamma, theta, vega, rho, d1, d2, and a spot sensitivity curve.",
                "Open Advanced only for optional model overrides such as Heston parameters.",
            ],
            # Placeholders only: a copied example must not price a demo contract.
            "example": {
                "spot": "<underlying price>",
                "strike": "<strike>",
                "years_to_expiry": "<years to expiry>",
                "vol": "<volatility as a decimal>",
                "rate": "<optional rate as a decimal>",
                "type": "CALL",
            },
        }
    if upper == "OSA":
        return {
            "purpose": "Multi-leg option strategy P&L curve from editable legs.",
            "scope": "model",
            "inputs": ["strategy", "spot", "strike", "short_strike", "years_to_expiry", "vol", "rate"],
            "steps": [
                "Use the visible strategy controls for call spread, long call, or straddle assumptions.",
                "Run to inspect the expiration payoff/P&L curve, net debit, and leg premium table.",
                "Open Advanced only for custom legs arrays.",
            ],
            # Shape only, not a priced case: no spot or strike is supplied by
            # default (T10). Every <...> must be replaced with a real input.
            "example": {
                "underlying": "<TICKER>",
                "strategy": "CALL_SPREAD",
                "legs": [
                    {"qty": 1, "strike": "<long strike>", "type": "CALL", "expiry": "<years>", "vol": "<implied vol>"},
                    {"qty": -1, "strike": "<short strike>", "type": "CALL", "expiry": "<years>", "vol": "<implied vol>"},
                ],
            },
            "example_note": (
                "Shape only. Enter the spot, or the underlying ticker to take its live quote, "
                "and every leg input; nothing is priced from defaults."
            ),
        }
    if upper == "TOP":
        return {
            "purpose": 'Most important market news right now, collapsed into stories with every corroborating source, from Awareness.',
            "scope": 'global',
            "inputs": ['hours', 'limit', 'min_quality', 'topics', 'asset_classes', 'countries', 'q'],
            "steps": [
                'Pick the window (hours) and the quality floor; optionally a topic, asset class or search text.',
                'Each row is one story: publisher and tier, UTC time, summary, entities, sentiment and the quality verdict with its reasons.',
                "Open '+N sources' to see every outlet that reported the same story.",
            ],
            "example": {'hours': 24, 'min_quality': 'standard'},
        }
    if upper == "NI":
        return {
            "purpose": 'News for one theme (macro, rates, energy, crypto, banks, chips …) from Awareness, quality-gated and sourced.',
            "scope": 'global',
            "inputs": ['topic', 'hours', 'limit'],
            "steps": [
                'Pick a topic preset and the window in hours, then Run.',
                'Rows are stories with publisher, tier, UTC time, summary, entities and sentiment.',
                'Empty means no story passed the quality floor in the window.',
            ],
            "example": {'topic': 'MACRO', 'hours': 48},
        }
    if upper == "CN":
        return {
            "purpose": 'Company news for one symbol: stories that name it prominently, with sources, sentiment and quality.',
            "scope": 'symbol',
            "inputs": ['symbol', 'hours', 'limit'],
            "steps": [
                'Pick a symbol (equity, crypto or BIST code) and the window, then Run.',
                'Only items where the company is salient are listed; market price rows are never mixed in.',
                "Open a row's sources to compare how outlets covered it.",
            ],
            "example": {'symbol': 'NVDA', 'hours': 168},
        }
    if upper == "NALRT":
        return {
            "purpose": 'High-importance market alerts from the last hours (central banks, macro releases, major corporate events).',
            "scope": 'global',
            "inputs": ['hours', 'min_importance', 'limit'],
            "steps": [
                'Set the look-back window and the importance threshold (70 by default), then Run.',
                'Critical rows score 85 or more; high rows 70 to 84.',
                'Every alert keeps its publisher, time and link.',
            ],
            "example": {'hours': 6, 'min_importance': 70},
        }
    if upper == "NSE":
        return {
            "purpose": 'Full-text news search across the Awareness corpus with an honest quality floor.',
            "scope": 'global',
            "inputs": ['q', 'symbol', 'hours', 'min_quality', 'limit'],
            "steps": [
                'Type search words (company names work) and optionally a symbol and window, then Run.',
                'Results respect the quality floor; when lower-quality matches exist the pane offers to show them.',
                'Each result links to the original article.',
            ],
            "example": {'q': 'buyback', 'hours': 720},
        }
    if upper == "ECO":
        return {
            "purpose": 'Economic calendar: scheduled and released macro events with actual, forecast, previous and surprise, merged from several providers.',
            "scope": 'global',
            "inputs": ['country', 'days', 'from', 'importance', 'status'],
            "steps": [
                'Pick countries, the start date and window, and the minimum importance, then Run.',
                'Released rows show actual versus consensus with the surprise direction; central-bank decisions are marked.',
                'Each row lists the providers that supplied it.',
            ],
            "example": {'country': 'US,EU,GB,JP,TR', 'days': 7, 'importance': 2},
        }
    if upper == "MEET":
        return {
            "purpose": 'World events board: upcoming central-bank meetings and macro releases plus country holidays and headlines, from Awareness.',
            "scope": 'global',
            "inputs": ['countries', 'days_ahead', 'days_back', 'impact', 'kind', 'limit'],
            "steps": [
                'Pick countries and the window, optionally an impact level or event kind, then Run.',
                'Calendar rows come from the merged Awareness economic calendar; holidays from public and exchange calendars.',
                'An empty forward window is reported as empty, not as OK.',
            ],
            "example": {'countries': 'US,EU,TR', 'days_ahead': 14},
        }
    if upper == "EVTS":
        return {
            "purpose": 'Corporate events for one company: earnings dates, dividends, splits, IPO and SEC filings, upcoming and recent.',
            "scope": 'symbol',
            "inputs": ['symbol', 'days_back', 'days_ahead', 'types'],
            "steps": [
                'Pick a symbol and the windows, optionally restrict the event types, then Run.',
                'Upcoming events are listed soonest first, recent ones newest first.',
                'Each row names its source (Nasdaq calendar or SEC EDGAR).',
            ],
            "example": {'symbol': 'AAPL', 'days_back': 90, 'days_ahead': 180},
        }
    if upper == "DVD":
        return {
            "purpose": 'Dividends for one equity: confirmed upcoming ex-dates from the Awareness calendar plus the paid history.',
            "scope": 'symbol',
            "inputs": ['symbol', 'history'],
            "steps": [
                'Pick a symbol, then Run; switch history off to see only upcoming payments.',
                'Upcoming rows show ex, record and pay dates with the amount; history comes from the market-data provider.',
                'Nothing is estimated: no rows means no dividend data was found.',
            ],
            "example": {'symbol': 'KO', 'history': True},
        }
    if upper == "CACT":
        return {
            "purpose": 'Corporate actions for one equity: dividends, splits and material 8-K filings, merged and de-duplicated.',
            "scope": 'symbol',
            "inputs": ['symbol', 'days_back', 'days_ahead'],
            "steps": [
                'Pick a symbol and the windows, then Run.',
                'Rows carry their source; duplicates across providers are merged.',
                '8-K rows list their decoded item numbers.',
            ],
            "example": {'symbol': 'AAPL', 'days_back': 365, 'days_ahead': 90},
        }
    if upper == "TRDH":
        return {
            "purpose": 'Trading sessions, lunch breaks, early closes and holidays for exchanges, computed from official exchange calendars.',
            "scope": 'global',
            "inputs": ['exchanges', 'days'],
            "steps": [
                'Pick exchanges (MIC codes or common names) and the number of days, then Run.',
                "Each exchange shows today's session in local and UTC time, whether it is open now, and upcoming closures.",
                'Early closes and lunch breaks come from the exchange rule sets.',
            ],
            "example": {'exchanges': 'XNYS,XIST,XTKS', 'days': 14},
        }
    if upper == "PAPR":
        return {
            "purpose": "Simulate trading in named PAPER portfolios: open a portfolio, see its positions, orders and fills marked to live quotes, place market, limit, stop or stop_limit orders with slippage and fees, copy a live account into paper, send basket or broadcast orders, and preview or submit a target-position order. Every figure is labelled PAPER.",
            "scope": "PAPER portfolios stored in the app data folder; live accounts only through their broker adapters and typed confirmation.",
            "inputs": ["action", "portfolio", "name", "new_name", "starting_cash", "amount", "slippage_bps", "fee_bps", "confirm", "symbol", "side", "quantity", "order_type", "limit_price", "stop_price", "leverage", "margin_mode", "reduce_only", "time_in_force", "client_id", "order_id", "order_status", "source", "legs", "previous", "accounts", "confirmations", "broker", "target_qty"],
            "steps": ["action=create with name and optional starting_cash, slippage_bps, fee_bps to open a PAPER portfolio.", "action=overview with portfolio (name or pf_ id) to mark it to live quotes and read positions, orders, fills and account (cash, equity, margin, unrealized and realized P&L).", "action=order with portfolio, symbol, side, quantity and order_type (market, limit, stop, stop_limit) plus limit_price or stop_price; leverage above 1x only for crypto; margin_mode cross or isolated; reduce_only shrinks an existing position.", "action=cancel with portfolio and order_id; action=top_up with amount; action=reset; action=delete with confirm set to the exact portfolio name.", "action=replicate with source (account name) and new_name; cash is topped up when needed and skipped symbols are listed.", "action=basket_preview or basket_submit with legs (JSON array of broker, symbol, side, quantity, order_type); live legs need confirmations (JSON object of account name to typed label); previous retries only failed legs.", "action=broadcast_preview or broadcast_submit with accounts (JSON array) and the order fields symbol, side, quantity, order_type.", "action=target_preview or target_submit with broker, symbol and target_qty (signed); the delta to target is computed from a fail-closed position read."],
        }
    if upper == "ORDQ":
        return {
            "purpose": "Order queue and kill switch: pending approvals for bot, agent and workflow orders, pre-trade risk limits, safety events and broker round-trip latency. Approve, reject, kill switch, limit save and order cancel are separate typed-confirmation routes.",
            "scope": "global",
            "inputs": ["none: the read snapshot takes no parameters"],
            "steps": ["Call ORDQ with no parameters to read queue.pending, queue.recent, risk_limits, events, latency and sources.", "Read risk_limits: a null field means the limit is OFF; risk_limits null means the limits file is unreadable and every new order is blocked.", "To approve a queued item, POST /api/trading/queue/{id}/approve with confirmation_token equal to the account label (paper is its own name).", "To reject, POST /api/trading/queue/{id}/reject with reason of at least 3 characters.", "To stop everything on selected accounts, POST /api/trading/kill-switch with accounts[], confirmation KILL, account_labels{} and optional flatten and stop_bots; read the per-account steps.", "To change limits, PUT /api/trading/risk-limits; open working orders with GET /api/broker/orders?name=, cancel with DELETE /api/broker/orders/{id}?name="],
        }
    if upper == "MCP":
        return {
            "purpose": "Read the status overview of registered external MCP servers and the showMe export categories, for an LLM or the pane.",
            "scope": "Read-only. Never starts, stops, restarts or calls a server, and never toggles a tool or an export category. Use the /api/mcp routes for those actions.",
            "inputs": ["none: the snapshot takes no parameters"],
            "steps": ["Call with no parameters (the function takes none).", "Read rows: one per registered server with id, name, transport, enabled, auto_start, status (stopped, starting, running or error), tool_count (null until the tools are loaded) and last_error.", "Read summary: servers, running, errored, export_categories_enabled, export_categories_total and export_categories.", "Quote status and tool counts as the registry state of this process; a null tool count means not loaded, not zero."],
        }
    if upper == "NSIG":
        return {
            "purpose": "Shows which tickers the news is talking about, whether a topic's story volume is spiking against its own history, which tickers and stories are covered together, which countries the stories name, and the prediction markets linked to the top tickers.",
            "scope": "global",
            "inputs": ["hours", "limit"],
            "steps": ["Set hours (6, 24 or 72) to choose the window; change is measured against the equal window before it.", "Read the Trending tab for tickers ranked by stories, with change, tone and latest headline.", "Read Volume spikes; it stays in warming until 24 hours with stories exist, then flags topics with z of 3 or more.", "Read Signals for ticker pairs covered together and stories picked up by three or more publishers.", "Read Geography for stories per country and the geocoded share; Markets lists Polymarket odds for the top tickers, labelled as market-implied."],
        }
    if upper == "MNA":
        return {
            "purpose": "Run one M&A analysis on deal terms the user enters, or scan SEC EDGAR for merger filings.",
            "scope": "none: no instrument required; the analysis runs on user-entered terms",
            "inputs": ["analysis", "payload", "query", "forms", "date_from", "date_to", "limit"],
            "steps": ["Set analysis to lbo, accretion, exchange_ratio, synergies, premium, football_field, monte_carlo or deal_scan.", "For every analysis except deal_scan, pass payload as a JSON object of deal terms; percentages are fractions (0.25 for 25%); a missing field returns status input_error naming it.", "For deal_scan, optionally set query (EDGAR full-text phrase), forms (comma list, default 8-K, S-4, DEFM14A), date_from, date_to and limit (1-100). Rows carry null terms when the snippet does not state them.", "Read result for the analysis output, sources, as_of and warnings."],
        }
    if upper == "ALTV":
        return {
            "purpose": "Value or measure an alternative investment from user-entered inputs.",
            "scope": "none: no instrument or portfolio state is read",
            "inputs": ["analysis", "payload"],
            "steps": ["Set analysis to startup, private_funds, hedge_fund or real_estate.", "Pass payload as a JSON object. startup takes vc, berkus, scorecard, first_chicago, risk_factor and required_exit blocks; private_funds takes cash_flows (date and amount, contributions negative) and nav {date, value}; hedge_fund takes monthly_returns as decimals plus management_fee, performance_fee and risk_free_rate; real_estate takes purchase_price, rent_lines, expense_lines, vacancy_pct and the hold, exit and loan inputs.", "Read result for the analysis output; a missing or invalid field returns status input_error naming it."],
        }
    if upper == "FCST":
        return {
            "purpose": "Model-based forecasts, forecast accuracy, decomposition and anomaly flags, stationarity and causality tests, and VaR for a symbol, a FRED series or the held portfolio, all computed from real history with gaps reported as gaps.",
            "scope": "Symbol, FRED id or portfolio (risk view only). Daily closes from yfinance; FRED via the existing adapter. Panes call one view per tab.",
            "inputs": ["view: forecast | decompose | tests | risk (default forecast)", "symbol (instrument) or fred_id", "scope: symbol | portfolio (risk only)", "target: level | return", "window: bars of history (default 756)", "horizon: forecast steps (default 30, max 120)", "season: seasonal period (default 5)", "model: auto | arima | holt_winters | naive | seasonal_naive | drift", "d: auto | 0 | 1 | 2", "period and anomaly_method (residual_mad | zscore | iqr) and anomaly_threshold (decompose)", "granger_with (symbol) and granger_lag (tests)", "confidence: 0.95 | 0.99, horizon_days, n_sims, seed (risk)"],
            "steps": ["forecast: choose d by ADF+KPSS unless given; backtest naive, seasonal naive, drift, Holt-Winters and ARIMA at up to 10 steps over 8 origins; pick the lowest-MAE model under model=auto; return forecast, 80/95 bands (ARIMA), seeded fan, fitted values and scorecard", "decompose: classical additive decomposition with the given period; flag anomalies on the residual (residual_mad) or on returns (zscore, iqr)", "tests: ADF, KPSS, verdict, recommended d, ACF/PACF with suggested order, Ljung-Box, Jarque-Bera, moments, normal/Student-t/Laplace fits, optional Granger against granger_with", "risk: parametric, historical, Monte Carlo VaR and historical CVaR on the same return sample; nine dated stress windows over the real close history; portfolio scope rebuilds an index from current holdings"],
        }
    if upper == "FACT":
        return {
            "purpose": "Test whether a cross-sectional factor (momentum, low volatility, value, size) ranks future returns over a universe: IC and ICIR, quantile spread, and OLS exposure of a target to regressor ETFs.",
            "scope": "portfolio",
            "inputs": ["symbols (or universe, comma list, at least 5)", "factor (momentum | low_vol | value | size)", "horizon (trading days, 5-126, default 21)", "buckets (2-10, default 5)", "target (symbol regressed on regressors, default first symbol)", "regressors (ETF list, default SPY,IWM,VLUE,MTUM,QUAL,USMV)", "days (calendar lookback, default 1460)"],
            "steps": ["Pass symbols as a comma list of at least five tickers; omit to use the default 20-name large-cap set.", "Pick factor and horizon; samples are non-overlapping, one every horizon days.", "Read factors[] for IC mean, ICIR, t-stat, p-value and rank IC per factor; unavailable factors carry a reason.", "Read quantiles for bucket mean forward returns, the spread and monotonicity.", "Read exposure for OLS coefficients, standard errors, p-values, R2 and adjusted R2 of the target against the regressors.", "Value and size are a current fundamentals snapshot (look-ahead biased); quality is reported unavailable."],
        }
    if upper == "COT":
        return {
            "purpose": "CFTC Commitments of Traders: find a futures market by name, then read its weekly positions per trader group (Legacy, Disaggregated or TFF) with week-on-week changes, a three-year percentile of the net positions and open interest, and the history chart. Keyless; cached until the next Friday release.",
            "scope": "global",
            "inputs": ["market (CFTC contract code, e.g. 088691 for gold; default 088691)", "query (market name search text, at least two characters; search mode when market is absent)", "report_type (legacy, disaggregated or tff; default disaggregated)", "lookback (1Y, 3Y, 5Y or MAX weeks of history served; default 3Y)"],
            "steps": ["To find a market, pass query with a market name such as GOLD or EURO and pick a returned code.", "Run with market and report_type to read the weekly table, the sentiment cards and the history.", "Read sentiment.commercial and sentiment.speculative for the net, the three-year percentile, the sample size and the bias label; a percentile is withheld until 52 weeks exist.", "A market a report type does not publish shows as empty with not_published; an unreachable CFTC API shows provider_unavailable, and a stale cached answer is labelled with its report date."],
        }
    if upper == "ARENA":
        return {
            "purpose": "Run a paper-only competition between LLM agents and read its leaderboard, equity curves, decisions and evaluation report. Never places a real order.",
            "scope": "portfolio",
            "inputs": ["action", "config"],
            "steps": ["Call action=configure with config as a JSON string: agents (2 to 6 entries, each name, provider anthropic or openai, model, prompt), symbols (up to 8), starting_capital, fee_bps, slippage_bps, round_seconds (60 to 3600). This starts a new competition and resets the books.", "Call action=view on the live cadence to read the leaderboard, equity, decisions and trades. A due round runs on the way in.", "Call action=report to add the evaluation bundle (report.markdown and report.json).", "Use action=pause, resume, force_round or reset to control the running competition. Each agent needs its provider key in the environment (ANTHROPIC_API_KEY or OPENAI_API_KEY); agents without one are reported as blocked."],
        }
    if upper == "GOV":
        return {
            "purpose": "Find and preview public government open data: CKAN datasets and publishers on curated portals, US Treasury Fiscal Data series, Census ACS state estimates and Congress.gov bills.",
            "scope": "global",
            "inputs": ["source", "portal", "base_url", "view", "query", "rows", "resource_url", "dataset", "limit", "year", "variable"],
            "steps": ["Set source to ckan, treasury, census or congress.", "For ckan: choose portal (data_gov, data_gov_uk, open_canada, hdx or custom with base_url), view (datasets or organizations) and an optional query; rows caps the list at 100.", "For ckan resource preview: pass resource_url of a CSV or JSON resource to get columns and up to 200 rows.", "For treasury: choose dataset (avg_interest_rates or debt_to_the_penny) and limit (1 to 500).", "For census: choose variable (B01003_001E, B19013_001E, B25001_001E) and year (ACS 5-year vintage 2009 to 2024, default 2023); set CENSUS_API_KEY optionally.", "For congress: set limit (1 to 250); needs CONGRESS_API_KEY in the environment, otherwise status needs_key is returned.", "Read status first: ok, no_data, provider_unavailable, input_error or needs_key. Gaps are null values, never zero."],
        }
    if upper == "SOVR":
        return {
            "purpose": "Compare sovereign 10-year government yields and spreads across a curated country set, with agency ratings where a free source lists them.",
            "scope": "global",
            "inputs": ["countries", "history_months", "live"],
            "steps": ["Leave countries empty for the curated set (USA, DEU, GBR, FRA, ITA, ESP, JPN, CAN, AUS, KOR, CHN, TUR) or pass ISO3 codes comma-separated.", "history_months sets the monthly yield history returned for charts (12 to 240).", "live=true reads FRED OECD series, the ECB curve and the ratings page; live=false returns no data (status not_requested).", "Read countries[].yield_10y_pct (null means gap with yield_gap_reason), countries[].spreads_bp (bp vs DEU, USA, JPN, CHN), countries[].rating (null when not listed) and the cds block (always unavailable)."],
        }
    if upper == "SURF":
        return {
            "purpose": "List every surface showMe can draw by category with its data tier and supported views, or compute one surface from keyless data (FRED, Yahoo) or a user CSV.",
            "scope": "global",
            "inputs": ["surface", "root", "spread", "symbols", "benchmark", "positions", "method", "days", "custom_shock", "csv_text"],
            "steps": ["Leave surface as catalogue to list every surface grouped by category with its tier and views.", "Set surface to one computed id: oas, forward_curve, crack_crush, realised_vol, policy_path, fx_forward_points, basket_var, rolling_beta, rolling_drawdown, pca, stress_pnl or custom_csv.", "For forward_curve or realised_vol set root (CL, NG, GC, ZC, ZS, RB, HO); for crack_crush set spread (crack321 or crush).", "For basket_var, rolling_beta, rolling_drawdown and pca set symbols (comma list); rolling_beta also takes benchmark; basket_var takes method (historical or parametric).", "For stress_pnl set positions as SYMBOL:VALUE pairs and optional custom_shock as a fraction.", "For custom_csv set csv_text to the CSV body (columns x, y, z; header aliases accepted).", "Read status: ok draws the grid; provider_unavailable or input_error carries reason and no values; null cells are gaps."],
        }
    if upper == "DEXP":
        return {
            "purpose": "Browse official macro series and chart up to six normalised series with cards, an observation table, dual axes, CSV export with provenance and saved sets.",
            "scope": "macro",
            "inputs": ["provider (dbnomics|ecb|worldbank|eurostat|bls|fred|ons|statcan|bcb|eia)", "series_id (provider code; DBnomics PROVIDER/DATASET/SERIES; ECB FLOW/KEY)", "date_range (1Y|3Y|5Y|10Y|20Y|MAX)", "country (World Bank ISO3)", "filters (Eurostat dimension=CODE list)", "query (search words, min 2 chars)", "dbn_provider, dbn_dataset (DBnomics browser)"],
            "steps": ["mode=providers lists sources and whether optional keys are present (never the key itself)", "mode=presets lists curated series grouped by provider", "mode=search (DBnomics, World Bank, FRED) returns results for the query", "mode=datasets walks DBnomics providers, then datasets, then series", "mode=fetch once per selected series returns data.series.observations (gaps null), data.cards (latest, change, yoy) and data.source/as_of", "any provider failure shows data.data_state (key_missing, rate_limited, not_found, provider_unavailable, empty, input_error) with data.next_actions"],
        }
    if upper == "RPT":
        return {
            "purpose": "Save a report built on the Report Builder canvas, list saved reports, reopen one, or delete one. Reports are JSON documents in the app data folder.",
            "scope": "global",
            "inputs": ["action", "id", "title", "document"],
            "steps": ["Set action to list to see saved reports, newest first, with id, title, block count and saved time.", "Set action to save with a title and a document object that has a blocks list; leave id empty to derive one from the title, or pass an existing id to replace that report.", "Set action to load with the id of a saved report to get its document back unchanged.", "Set action to delete with the id of a saved report; the result says whether a file was removed.", "Ids are lowercase slugs of 1 to 64 characters; any other id is refused with input_error, and documents above 2 MB are refused."],
        }
    if upper == "SHEET":
        return {
            "purpose": "Tell the palette and other callers whether a saved spreadsheet workspace exists on this machine, and how many sheets and when it was last saved.",
            "scope": "Local state under the app data directory; no provider, no login; rows is always empty.",
            "inputs": ["action (only 'status' is supported; any other value returns input_error)"],
            "steps": ["Call with action=status (or no action).", "Read data.saved (bool), data.sheet_count, data.saved_at (UTC ISO) and data.limits (row_cap 10000, col_cap 200, import_max_bytes, export_max_sheets).", "Cell values are never returned: the workbook lives in the browser and the autosave file is state/sheet/workspace.json."],
        }
    if upper == "VSL":
        return {
            "purpose": "Vessel positions and identity from AISStream (free key AISSTREAM_API_KEY), with views for fleet, IMO/MMSI lookup, bounding-box area, vessel track, port geocode and destination routes. Without the key it reports key_missing and never samples vessels.",
            "scope": "Global by default; bbox narrows the fleet region count and area search; positions older than two hours are not shown as current.",
            "inputs": ["view: fleet | lookup | area | track | ports | routes (default fleet)", "imo: comma list of 7-digit IMO numbers (lookup)", "mmsi: comma list of 9-digit MMSI numbers (lookup), or one MMSI for track", "bbox: lat_min,lon_min,lat_max,lon_max (area required; fleet optional region count)", "query: port or place name (ports)", "listen_seconds: 5 to 60, length of one AISStream session for fleet (default 20)"],
            "steps": ["Read AISSTREAM_API_KEY; without it return status key_missing and no vessel for fleet.", "fleet: open one bounded websocket session (cached 60 s per box), write positions and static data to the local AIS store, return the latest fix per vessel in the last 2 hours with KPIs.", "lookup: match IMO or MMSI against the store; list not_found and rejected tokens.", "area: filter the store's latest fixes by bbox; no new connection.", "track: return locally recorded fixes for one MMSI, oldest first, with history_starts.", "ports: geocode '<query> port' via OpenStreetMap Nominatim (1 req/s, cached).", "routes: group the latest fixes by self-reported destination; progress is always null."],
        }
    if upper == "GTAI":
        return {
            "purpose": "Trade-policy interventions announced in the Global Trade Alert database, for a country or keyword. Requires GTA_API_KEY; missing key is reported, no row is invented.",
            "scope": "Announcements in the last days window (1 to 365); the country filter matches the implementing jurisdiction text.",
            "inputs": ["days: integer 1 to 365 (default 90)", "country: implementing country name (text)", "keyword: matched against intervention type and sector (text)"],
            "steps": ["Read GTA_API_KEY; without it return status key_missing.", "POST the announcements window to the GTA v1 data endpoint with the APIKey header.", "Normalise each row; absent fields become null.", "Filter by country and keyword client-side and return rows with source links."],
        }
    if upper == "TPCL":
        return {
            "purpose": "Calculate tariff revenue, deadweight loss and removal gain for inputs the user sets, with each formula shown. No market data is fetched and no elasticity is assumed.",
            "scope": "Small-country partial equilibrium; a single good at world price; no retaliation. Calculation only, no live refresh (live_seconds 0).",
            "inputs": ["import_value_usd: baseline imports in USD (required, above 0)", "tariff_pct: ad valorem tariff in percent, 0 to 500 (required)", "elasticity: import demand elasticity above 0 and up to 20 (required, user assumption)", "pass_through: 0 to 1, default 1.0 labelled as assumption"],
            "steps": ["Validate inputs; a missing elasticity or import value returns needs_input.", "Compute M1 = M0*(1 - e*p*t), revenue = t*M1, DWL = 0.5*t*(M0-M1), price rise = p*t.", "Compute the removal case (tariff zero) and the efficiency gain = DWL avoided.", "Return the 5x5 sensitivity grid and the formula list."],
        }
    if upper == "NOTE":
        return {
            "purpose": "Create, read, edit, delete, favourite, archive and export notes kept on this device. Use it to write research notes that link to tickers.",
            "scope": "Local notes store only (notes.json under the app data folder). No provider is called.",
            "inputs": ["action (list, get, save, delete, flag, export)", "id", "title", "body", "category", "priority (low, normal, high)", "sentiment (bullish, neutral, bearish or empty)", "tags (comma-separated)", "tickers (comma-separated)", "view (active, favourites, archived, all)", "sort (updated, title, priority)", "q", "favourite", "archived"],
            "steps": ["Call action=list with optional view, category, q and sort to get rows, totals, categories and as_of.", "Call action=save without id to create a note (title required), or with id to update it; each save sets updated_at.", "Call action=get with id to read one note with its symbols.", "Call action=flag with id and favourite or archived to change those flags.", "Call action=export with id to write the note as a .md file into the managed file store with source NOTE.", "Call action=delete with id to remove a note permanently."],
        }
    if upper == "FILES":
        return {
            "purpose": "List, preview, upload, save, rename and trash files that showMe itself stored (notes exports, Save As copies and uploads), with the source recorded at write time and storage used against an optional budget.",
            "scope": "Managed store under <app data>/state/files only. Deletes move files to <app data>/state/files_trash and can be restored.",
            "inputs": ["action (list, preview, upload, save_as, rename, delete, restore)", "name", "new_name", "names (comma-separated or list)", "content", "encoding (text or base64)", "overwrite", "trash_name", "q", "type", "source (all, NOTE, SAVE_AS, UPLOAD, UNKNOWN)", "budget_mb"],
            "steps": ["Call action=list with optional q, type, source and budget_mb to get rows, storage (used_bytes, budget_bytes, used_pct), trash and source_counts.", "Call action=preview with name to get up to 65,536 characters of text, or binary and empty notices.", "Call action=upload with name, content and encoding=base64 (or text), or action=save_as with name and content, to store a file.", "Call action=rename with name and new_name, or action=delete with names to move files to trash.", "Call action=restore with trash_name (from list.trash.items) to bring a trashed file back."],
        }
    if upper == "DOCS":
        return {
            "purpose": "Look up what a function does, its inputs, output fields, methodology and provider chain, generated from the same registry the panes use.",
            "scope": "In-process manifest and handler registries only. No provider is called.",
            "inputs": ["action (catalog or function)", "code", "q", "category"],
            "steps": ["Call action=catalog with optional q and category to list functions with code, name, category, intent and input_count.", "Call action=function with code (for example DES) to get one function page: inputs, fields, methodology, providers and semantic tests."],
        }
    if upper == "SUPH":
        return {
            "purpose": "Implied circulating supply history for a crypto asset, with the reported total and max supply as reference lines. Burned supply is always a gap because no free verifiable source is wired.",
            "scope": "symbol",
            "inputs": ["symbol", "days"],
            "steps": ["Pass the crypto ticker as symbol, for example BTC, ETH or SOL.", "Set days to 30, 90, 365 or max (default 365).", "Read series[].implied_circulating (derived: market cap divided by price) and series[].price_usd.", "Read snapshot.total_supply and snapshot.max_supply for reference lines; they are null when CoinGecko does not report them.", "snapshot.burned_supply is always null."],
        }
    if upper == "WLT":
        return {
            "purpose": "Read a public on-chain address: token and native holdings priced in USD with portfolio share, or classified transaction activity. Read-only.",
            "scope": "address",
            "inputs": ["chain", "address", "section"],
            "steps": ["Set chain to ethereum, base or solana.", "Pass the public address: 0x-prefixed 40 hex on EVM chains, base58 on Solana.", "Set section to holdings (balances, USD value, share, unpriced gaps) or activity (classified transactions).", "Read rows; unpriced holdings have usd_value null and no share.", "Nothing is signed or sent; no key is needed."],
        }
    if upper == "SWQ":
        return {
            "purpose": "Preview a Solana token swap quote (read-only) from the Jupiter public quote API, with minimum received, price impact and route legs.",
            "scope": "pair",
            "inputs": ["from_mint", "to_mint", "amount", "slippage_bps"],
            "steps": ["Pass from_mint and to_mint as base58 Solana token mint addresses.", "Pass amount as a positive number of whole input tokens.", "Set slippage_bps to 10, 50, 100 or 300 (default 50).", "Read quote.out_amount, quote.min_received, quote.price_impact_pct and quote.route.", "status empty means no route was found; a quote is never invented."],
        }
    if upper == "FIIF":
        return {
            "purpose": "Read India institutional flows: daily FII/FPI and DII buy, sell and net in INR crore from the NSE trading activity report, with cumulative and rolling 5- and 20-session sums built from the sessions this app has stored.",
            "scope": "global",
            "inputs": ["lookback"],
            "steps": ["Choose the history window: lookback 20D, 60D, 1Y or MAX (default 60D); rolling sums always use every stored session.", "Read the latest FII/FPI, DII and combined net; a missing leg shows as a dash, never zero.", "Open Table for buy, sell and net per session, or Rolling for the 5- and 20-session sums; Export CSV saves the stored sessions with source and as-of.", "If the status says NSE is unreachable or the session is not yet published, the stored sessions still show; the history grows one session per day the app sees NSE data."],
        }
    if upper == "QLAB":
        return {
            "purpose": "Run one quant research tool selected by mode: labels, factor, topk, cfa, book, avs.",
            "scope": "Research output only. Nothing places an order. Missing data is null with a named status.",
            "inputs": ["mode (labels|factor|topk|cfa|book|avs)", "symbol (labels, cfa, book)", "universe (comma-separated, max 15; factor, topk)", "expression (factor, topk score; whitelisted: ts_mean, ts_std, delay, delta, ts_max, ts_min, ts_corr, rank, zscore, abs, log, sign over open/high/low/close/volume)", "processors (factor; zscore, winsorize, rank, tanh, fillna)", "ic_horizon (factor; 0 disables)", "label_method (labels; triple_barrier|fixed_horizon|trend_scanning)", "horizon (labels, bars)", "k, n_drop, rebalance_every (topk)", "analysis (cfa; trend|bootstrap_mean|t_test|permutation|sample_size)", "sigma, margin, confidence (cfa sample_size)", "side, size (book; buy|sell, base units)", "mid, inventory, gamma, sigma, time_left (avs)"],
            "steps": ["labels: fetch closes via yfinance, build labels with purge_bars = horizon, return labels, dates, class shares and warnings", "factor: validate expression, fetch each symbol, evaluate over the panel, apply processors, return latest ranked scores", "topk: rank universe on expression, run TopK-Dropout, return equity, turnover, holdings and summary", "cfa: trend, bootstrap, t-test or permutation on real closes; sample_size needs no provider", "book: fetch Binance keyless L2 depth and walk the ladder for the size", "avs: pure Avellaneda-Stoikov model from the inputs"],
        }
    if upper == "CIDX":
        return {
            "purpose": "Build a base-100 custom index from a list of 2 to 40 symbols using one of ten weighting methods, rebalanced on a calendar schedule, and compare it with a benchmark on the same dates.",
            "scope": "Equities, ETFs and indices with daily closes from yfinance. History is 1 to 10 years. Market-cap and float weights use the current reference snapshot at each rebalance.",
            "inputs": ["symbols", "method", "rebalance", "benchmark", "years", "cap", "fundamentals"],
            "steps": ["Pass symbols as a comma or space separated string (2 to 40 tickers).", "Choose method: equal, price, market_cap, float_adjusted, capped_market_cap, inverse_vol, min_variance, risk_parity, fundamental or momentum.", "Choose rebalance: monthly, quarterly, annual or none.", "Optionally set benchmark (default SPY), years (default 3), cap (0 to 1, used by capped_market_cap) and fundamentals (JSON map symbol to a positive value, required by fundamental).", "Read data.level (base-100 index), data.benchmark_level, data.constituents, data.rebalances, data.metrics and data.warnings. A status other than ok names what is missing; no other method is substituted."],
        }
    if upper == "GOAL":
        return {
            "purpose": "Estimate retirement readiness and the monthly saving needed for a goal, with a labelled Monte Carlo success probability for stated return assumptions. Not advice.",
            "scope": "A personal plan from user-entered ages, savings, contributions and return assumptions. Historical return assumptions come from a proxy index's calendar-year history.",
            "inputs": ["current_age", "retire_age", "end_age", "current_savings", "annual_contribution", "contribution_growth", "withdrawal_rate", "return_source", "proxy", "expected_return", "volatility", "inflation", "goal_amount", "goal_years", "mc_trials", "mc_seed"],
            "steps": ["Set current_age < retire_age <= end_age (otherwise input_error).", "Set current_savings, annual_contribution and contribution_growth; withdrawal_rate is the year-one draw as a share of the retirement balance.", "Set return_source to manual (use expected_return and volatility) or historical (use the proxy's CAGR and volatility; the manual values are used and labelled when history is unavailable).", "Set goal_amount in today's money and goal_years for the goal date.", "Read data.retirement (deterministic path and depletion year), data.monte_carlo (success_probability, bands p10/p50/p90, seed and label), data.goal (required_monthly, funded ratio without new saving) and data.assumptions with their sources."],
        }
    if upper == "ASIA":
        return {
            "purpose": "Read China A-share and Hong Kong market data without a login: realtime ranking, Stock Connect and margin flows, single-stock main fund flow, industry and concept boards, top holders, financial summary, popularity ranking, regional equity baskets and a raw endpoint explorer.",
            "scope": "Catalog entry for CN A-share and HK questions and for regional equity basket checks. Every answer carries source and as_of; provider outages return status provider_unavailable with a warning, never zero rows.",
            "inputs": ["view: board | flows | boards | company | hot | baskets | explorer", "market: CN | HK (board view)", "sort: turnover | change | volume (board view, top N)", "flow: hsgt | margin | fund_flow (flows view)", "days: 5..120 (flows and explorer history)", "symbol: A-share code such as 600519 or 000001 (fund_flow, company, explorer)", "board_kind: industry | concept (boards view)", "board: BKxxxx board code to list constituents (boards view, explorer board_members)", "basket: india | china_adr | japan | korea | hong_kong | us_megacaps (baskets view)", "endpoint: explorer endpoint id such as hsgt_daily, cn_spot, top_holders (empty lists the catalogue)", "limit: 5..100 rows for ranking views"],
            "steps": ["Call ASIA with view=board, market=CN, sort=turnover for the top A-share listings by turnover.", "Call ASIA with view=flows, flow=hsgt, days=20 for Stock Connect turnover; read summary.net_published before quoting any net figure.", "Call ASIA with view=flows, flow=fund_flow, symbol=600519 for single-stock main fund flow (A-shares only).", "Call ASIA with view=company, symbol=600519 for holders in blocks.holders and financials in rows.", "Call ASIA with view=baskets, basket=india for quotes and breadth; missing names are gaps with error text.", "Check data.status before using rows: provider_unavailable or input_error means no data; empty means the provider returned nothing."],
        }
    if upper == "CONX":
        return {
            "purpose": "Show every data connector showMe has with its key requirement, status and last successful call; test one connector; run one documented endpoint with a rows preview; map a pasted JSON or CSV sample to columns and save it as a reusable dataset; show the Python environment read-only; inspect live stream-hub channels.",
            "scope": "Connectors are the adapter modules under showme.engine.data_sources and showme.providers. Probes and documented endpoints are the free keyless routes in the connector_catalog PROBES table (CoinGecko, mempool.space, Open-Meteo, GDELT, SEC ticker map) plus FRED with a key. A connector with no probe reports no_probe.",
            "inputs": ["action", "connector_id", "endpoint", "params", "raw", "payload_text", "rows_path", "mapping", "dataset_name", "dataset_id"],
            "steps": ["action=catalogue: no inputs; returns groups, counts, rows with status (ready only after a successful call this session), key_required, key_present, rate_limit, last_success_at, endpoints.", "action=test with connector_id (for example crypto/coingecko): reachability and provider probe; returns ok, provider_unavailable, key_missing or no_probe.", "action=run with connector_id, endpoint (for example simple_price), params as a JSON object string, raw=true to include the payload text: returns rows (first 200), count, columns, source, as_of.", "action=inspect with payload_text (pasted JSON or CSV): returns candidate row paths with counts and keys.", "action=map_preview with payload_text, rows_path and mapping [{column, path, type}] (type text|number|date|bool): returns mapped rows and per-column filled, missing and coerce_failed counts; without mapping it returns the fields to choose.", "action=save_dataset with payload_text, rows_path, mapping, dataset_name: persists the mapped rows under the app data directory; list_datasets and get_dataset (dataset_id) read them back.", "action=python_env: read-only interpreter and package versions.", "action=stream_topics: live stream-hub channels (topic, subscribers, state, last publish age, errors, last error); status hub_not_running when the hub has not started."],
        }
    if upper == "NINF":
        return {
            "purpose": "List ports, airports and power plants near a geocoded news location, nearest first, with honest dataset states.",
            "scope": "Story drawer (StoryDrawer) for a row that carries lat and lon; not a standalone pane.",
            "inputs": ["lat (required, -90..90)", "lon (required, -180..180)", "radius_km (optional, 1..500, default 150)", "kinds (optional list: port, airport, power_plant)"],
            "steps": ["Call NINF with lat, lon and radius_km from the story row.", "Read data.status: ok, no_results, dataset_missing, dataset_invalid, invalid_location or invalid_radius.", "Show data.items (kind, name, distance_km) nearest first, data.kinds_missing as not covered, and data.attribution with data.as_of.", "Never treat dataset_missing as an empty result."],
        }
    if upper == "SCRAPE":
        return {
            "purpose": "Read one table from a web address the user enters: an HTML table, a JSON list of objects, CSV, or RSS/Atom items. Returns the rows as the page states them, or a named failure.",
            "scope": "global",
            "inputs": ["url", "format", "table_index", "timeout"],
            "steps": ["Pass url as an http or https address. Local, private and reserved addresses are refused before any request.", "Leave format on auto to detect it, or pass html, json, csv or rss.", "For HTML pages with several tables, pass table_index (zero-based, 0 to 19).", "Read status: ok returns columns and rows; rejected, fetch_failed, unsupported or empty return a reason and no rows.", "The response is read once with a timeout (default 8 s, max 10 s) and a 2 MB cap; truncated=true says the page was cut."],
        }
    if upper == "AKSH":
        return {
            "purpose": "Run one of 20 curated public China and Hong Kong market endpoints (Eastmoney or Sina) with validated parameters and get the answer as a table, or the request sent and a provider state when it fails.",
            "scope": "China A-shares, Hong Kong stocks and indices, Shanghai index list, US stock and HK index quote lines, overseas futures and FX quote lines, China GDP, CPI, PMI, money supply and 70-city house prices, Stock Connect daily flow.",
            "inputs": ["endpoint", "secid", "symbol", "start", "end", "count"],
            "steps": ["Call with an empty endpoint to get the 20-endpoint catalogue (no network).", "Pick an endpoint id; pass secid for Eastmoney K-line and quote endpoints (for example 1.000001 or 116.00700), symbol for Sina endpoints (for example sh000001, gb_aapl, hf_CL), start and end as YYYY-MM-DD for K-lines, count (1 to 100) for rankings, reports and Sina K-lines.", "Read status: ok returns columns and rows; input_error gives the rejected parameter; provider_unavailable or no_data give the reason, never zero rows.", "Read request (url and params actually sent) and as_of for the latest data date."],
        }
    if upper == "FACM":
        return {
            "purpose": "Ask the configured LLM (Anthropic or OpenAI, from llm settings and the key store) for candidate factor expressions in the FACT grammar, score each on the universe's daily bars by per-date IC on a train window, and re-test the top candidates on a held-out window after an embargo of one horizon. Labelled modeled. Never runs on a timer.",
            "scope": "portfolio: a universe of symbols with yfinance daily bars and the user's configured LLM provider and key; no data is sent when no provider or key is configured",
            "inputs": ["universe (symbols, comma list, at least 5; default 20-name large-cap set)", "horizon (trading days, 5-126, default 21)", "days (calendar lookback, 60-3650, default 1460)", "candidates (number of expressions to request, 2-10, default 6)", "top_k (top candidates by absolute train IC carried forward, 1-5, default 3)"],
            "steps": ["Call only on an explicit user request: one run makes one request to the configured model.", "status llm_not_configured means nothing was sent; ask the user to choose a provider and save its key in Preferences.", "Read candidates[] for every proposal: parse_status, parse_error or eval_error, train and test IC summaries, decay (held-out minus train mean IC) and the model rationale.", "Read selected for the expressions carried forward, and windows for the train and held-out date ranges and the embargo.", "Read llm for provider, model and tokens_in and tokens_out. status llm_error names a model failure; no_valid_candidates means no proposal parsed and evaluated."],
        }
    if upper == "TAXR":
        return {
            "purpose": "Tax-year realized P&L report from the local tax-lot ledger, with short and long term split and a 30-day wash-sale check on loss sales.",
            "scope": "portfolio",
            "inputs": ["year"],
            "steps": ["Pass year (whole number 1970-2100); empty means the current UTC year.", "Reads recorded sales for that year and the short and long totals from the local ledger.", "Flags a loss sale when a ledger lot of the same symbol was opened within 30 days either side.", "Returns rows, totals and a disclaimer. Not tax advice."],
        }
    if upper == "PMAC":
        return {
            "purpose": "Historical sensitivity of the local book's monthly return to four macro factors, with coefficient, t-statistic, R-squared and sample size.",
            "scope": "portfolio",
            "inputs": ["none (reads the local book)"],
            "steps": ["Reads the local book's positions and prices their weights from the last close.", "Builds the covered sleeve's monthly return from five years of daily closes at current weights.", "Fetches CPIAUCSL, UNRATE, DGS10 and BAMLH0A0HYM2 from FRED's keyless CSV.", "Runs a univariate OLS per factor; samples under 24 months are flagged as indicative. Missing data is a reason, not zero."],
        }
    if upper == "VSLS":
        return {
            "purpose": "Vessel position summary from the local AIS store: count, moving or anchored split, average speed and the as_of of the newest fix. Without a configured AIS key it reports key_missing and no counts.",
            "scope": "global",
            "inputs": ["none: the function takes no parameters"],
            "steps": ["Read the local AIS store only when AISSTREAM_API_KEY is configured.", "Without the key return status key_missing with null counts.", "With the key return the count, moving/anchored, speed summary and as_of of the newest fix in the last 2 hours."],
        }
    if upper == "PLDR":
        return {
            "purpose": "Market pulse Leaders tab: ranks bundled S&P 500 names by market cap for overall, NYSE and Nasdaq boards, with coverage counts and as-of.",
            "scope": "S&P 500 constituent snapshot only; boards are ranks within that snapshot, not whole-exchange rankings.",
            "inputs": ["none: the function takes no parameters"],
            "steps": ["Call PLDR with no parameters.", "Read boards.overall, boards.nyse and boards.nasdaq, each with rows (symbol, name, venue, price, change_pct, market_cap, currency, as_of).", "Read quoted, capped, universe_size and as_of for coverage; status provider_unavailable means no rows and no zeros."],
        }
    if upper == "QLEX":
        return {
            "purpose": "Run one curated pricing, model, volatility or risk endpoint on typed inputs and return its values, curve, assumptions and source.",
            "scope": "Any ticker-free calculator; live spot and FRED rate are optional fill-ins the user triggers.",
            "inputs": ["endpoint (catalogue id, e.g. bs_price)", "params (JSON object of the endpoint's typed parameters, e.g. spot, strike, rate, vol, tau)"],
            "steps": ["Call GET /api/pricing-explorer/catalogue to list endpoints and their typed parameters.", "Call POST /api/pricing-explorer/run with {\"endpoint\": id, \"params\": {...}}; a 422 names the invalid parameter.", "Read outputs, rows and series; series are capped at 25 lines; assumptions and source are returned with every result."],
        }
    if upper == "BISD":
        return {
            "purpose": "Show a BIS statistics series for one dataset and country from a chosen year, with the BIS series key, unit and gaps as nulls.",
            "scope": "Country area code (for example US, GB, JP, DE or XM for the euro area); datasets are credit, property_prices and debt_securities.",
            "inputs": ["dataset: credit | property_prices | debt_securities (default credit)", "country: BIS area code, for example US (default US)", "from_year: first calendar year, 1940 to 2100 (default 2000)"],
            "steps": ["Validate dataset and from_year; an unknown dataset is an input error and no feed is read.", "Fetch the BIS bulk flow for the dataset (live_official, else cached_snapshot) reusing the btmm.py fetch and cache.", "Filter rows to the country and from_year; periods with no published value are null rows.", "Return rows with period, value, unit and series_key, plus source and as-of metadata."],
        }
    if upper == "CHMA":
        return {
            "purpose": "China macro series from NBS via the Eastmoney datacenter: CPI, PPI, GDP and PMI, with release date and YoY or MoM basis per row.",
            "scope": "global",
            "inputs": ["series"],
            "steps": ["Pick a series (cpi, ppi, gdp, pmi, or a named series) in the series picker.", "Run to read the monthly or quarterly rows with NBS source, release date and basis label.", "Missing months show as gaps, not zeros; the PMI 50 line separates expansion from contraction."],
        }
    if upper == "IMFX":
        return {
            "purpose": "IMF DataMapper indicator explorer: country-by-year values for one indicator, gaps as null, unit from DataMapper metadata.",
            "scope": "global",
            "inputs": ["mode", "query", "indicator", "countries", "start_year", "end_year"],
            "steps": ["Pick mode: list indicators (query filters them) or fetch values.", "Choose an indicator id from the list.", "Enter ISO3 country codes (multi-select) and an optional start and end year.", "Read the chart and table; a country without a value shows a gap, not a zero, and the unit and source are stated."],
        }
    if upper == "MKT":
        return {
            "purpose": "Returns the default market panels (regional equity baskets from ASIA BASKETS and WEI world-index regions) as a starting layout. Panels are user-owned and persisted client-side; the backend never returns prices for MKT.",
            "scope": "Catalog-invocable; returns the default panel catalogue with source and as-of metadata.",
            "inputs": ["view (fixed to \"defaults\")"],
            "steps": ["Call MKT with view=defaults.", "Read the default panel list (id, title, symbols, column) from the response.", "Quotes for panel symbols come from the live quote hook in the pane, not from this function."],
        }
    if upper == "OECD":
        return {
            "purpose": "OECD SDMX dataset explorer: observations for one dataflow with frequency and country controls, gaps as null, and the SDMX key shown.",
            "scope": "global",
            "inputs": ["mode", "query", "dataflow", "frequency", "countries", "rest", "key", "start_year", "end_year"],
            "steps": ["Search the OECD dataflow catalogue (query) and pick a dataflow.", "Choose frequency and countries, or give an explicit SDMX key.", "Set the start and end year.", "Read the chart; missing observations are gaps, and the key and unit are stated."],
        }
    if upper == "TEYC":
        return {
            "purpose": "Show Trading Economics country indicators (dataset country) or the government bond yield curve for one country (dataset yield_curve), with an honest key-required state when no TE key is configured.",
            "scope": "Macro, global by country name",
            "inputs": ["dataset: 'country' or 'yield_curve'", "country: TE country name, required for yield_curve", "indicator: optional TE indicator name for dataset country"],
            "steps": ["Pick dataset with the DATASET control; choose COUNTRY (required for the yield curve).", "If TRADINGECONOMICS_API_KEY is unset the pane shows the key-required banner and no rows.", "Otherwise rows show the TE country and indicator name with value and date; the yield curve shows tenor points with a two-date overlay against the previous close."],
        }
    if upper == "PMHL":
        return {
            "purpose": "List open prediction markets that share distinctive words with the headlines the user is viewing, showing market-implied yes probability and volume, labelled as odds not a forecast.",
            "scope": "News headlines on screen (NI or TOP side panel)",
            "inputs": ["headlines: list of headline strings from the visible feed"],
            "steps": ["Pass the visible headlines as headlines.", "Read rows: question (market), source (polymarket or manifold), yes_probability, volume.", "Read history for a selected market; null points are gaps, not zeros.", "If a source is down or empty, the panel names the source and reason; no market is invented for a headline without two shared distinctive words."],
        }
    if upper == "PMEX":
        return {
            "purpose": "Compare the ledger's dated buys and sells, and the open book at its latest close, with a benchmark index: Kaplan-Schoar PME and direct alpha.",
            "scope": "Ledger positions priced from yfinance daily closes. Price-only flows (no dividends or fees). Missing closes are reported as unpriced, never zero.",
            "inputs": ["benchmark (index ticker, default SPY)", "account (optional account label)", "yfinance_timeout (seconds, 1 to 12, default 8)"],
            "steps": ["Build dated contributions (buys) and distributions (sells) from the local ledger, optionally restricted to one account.", "Fetch benchmark daily closes through yfinance and value each flow at the close on or before its date.", "Value the open book at its latest close and compute the Kaplan-Schoar PME and the direct alpha.", "If cash flows are missing, timing is uncertain or a holding has no close, return the explicit warning and leave PME null."],
        }
    if upper == "EVALRPT":
        return {
            "purpose": "Generate an on-demand research evaluation report for a universe and a factor expression: IC, quantile spreads, net-of-cost drawdown and return, and holdout IC, with honest skipped sections when data is thin.",
            "scope": "Equity, ETF and index universes with daily OHLCV from the keyless yfinance provider; reached through the generic function-run route by code EVALRPT.",
            "inputs": ["universe", "expression", "forward_bars", "quantiles", "cost_bps", "oos_fraction", "days"],
            "steps": ["Enter a universe of symbols (universe) and a factor expression (expression).", "Set the forward-return horizon (forward_bars), the number of quantile buckets (quantiles), the flat cost per unit turnover (cost_bps) and the holdout fraction (oos_fraction).", "Run the function; the cover shows data source, date range, costs and sample size.", "Read each section's metrics with their method and n; check the skipped list for sections that lacked data.", "Export the bundle as HTML or CSV from the pane."],
        }
    if upper == "SECTOR":
        return {
            "purpose": "Compute one sector-specific valuation KPI for an equity, with the inputs shown and not_applicable outside the KPI's sector.",
            "scope": "equity",
            "inputs": ["kpi (p_tbv, efficiency_ratio, insurer_pb, rule_of_40, ltv_cac, biotech_pipeline)", "sector (optional override)", "industry (optional)", "price", "shares_outstanding", "book_equity", "intangibles", "non_interest_expense", "revenue", "revenue_growth", "margin", "arr", "customers", "annual_churn", "gross_margin", "sm_spend", "new_customers", "assets"],
            "steps": ["Pick the KPI in kpi and, if the provider does not classify the issuer, set sector.", "Provide the KPI's inputs; blank provider-backed inputs are sourced from the provider snapshot.", "Read the KPI value with its inputs and source; a KPI outside its sector returns not_applicable."],
        }
    if upper == "PERF":
        return {
            "purpose": "Show what fees take off a user's own monthly return series, statistic by statistic, with gross and net side by side.",
            "scope": "User-entered returns only; no market data, no provider. Result is recalculated when the inputs settle (about 350 ms); no timer.",
            "inputs": ["returns: monthly returns in percent, separated by commas, spaces or new lines (1.5 = +1.5%), or a JSON list; at least 2, at most 600", "management_fee_pct: annual management fee in percent on opening NAV, accrued monthly (0 to 20, default 2)", "performance_fee_pct: performance fee in percent (0 to 100, default 20)", "high_water_mark: true charges the performance fee only above the previous peak (default true); false charges it on any gain over opening NAV", "risk_free_rate_pct: annual risk-free rate in percent for the Sharpe ratio (-10 to 50, default 0)"],
            "steps": ["Parse returns into decimals and validate fee and rate bounds; a bad token is named in an input_error response.", "Compute gross statistics, then apply the fee schedule monthly and compute net statistics with the shared return_stats module.", "Return status ok with table rows (cagr, volatility, sharpe, max_drawdown, ending_nav) carrying gross, net and drag, plus total management and performance fees, net_returns, short_history flag, as_of and methodology."],
        }
    if upper == "ECBS":
        return {
            "purpose": "ECB Data Portal (SDMX, keyless) series with labelled presets or a typed FLOW/KEY, the SDMX key, value cards, and policy-rate level changes in basis points.",
            "scope": "macro",
            "inputs": ["preset (ecb-dfr | ecb-mro | ecb-hicp | ecb-gdp-growth | ecb-unemployment)", "series_id (FLOW/KEY, e.g. FM/B.U2.EUR.4F.KR.DFR.LEV; the key must select one series)", "date_range (1Y, 5Y, 10Y, 20Y, MAX)"],
            "steps": ["Resolve preset to its series id, or use series_id as given; reject unknown presets and malformed keys before any call.", "Fetch the SDMX series; a key matching several series returns candidate keys and no series.", "Return series, cards, rate_changes (policy-rate presets and FM policy-rate series), sdmx_key, and wirp_pairing.available=false with the reason."],
        }
    if upper == "EUST":
        return {
            "purpose": "Eurostat indicators by country (keyless JSON-stat dissemination API): one indicator, one frequency, up to five geo codes, each country with its own dataset code and filter string.",
            "scope": "macro",
            "inputs": ["indicator (gdp_growth | unemployment | hicp | population)", "freq (A | Q | M; defaults to the indicator default when not published)", "geos (comma-separated Eurostat geo codes, max 5, default EU27_2020,DE)", "date_range (5Y, 10Y, 20Y, MAX etc.)"],
            "steps": ["Pick the dataset and fixed filters for indicator and freq; append geo per country (HICP maps EA21 to EA20).", "Fetch each country concurrently; a failing or empty country keeps its named state and does not hide the others.", "Return series[] with observations (gaps null), dataset, filter_string, seasonal_adjustment, as_of, and the overall source."],
        }
    if upper == "STCA":
        return {
            "purpose": "Show Statistics Canada macro series (GDP, CPI, labour force, housing starts) by province, with the table and vector ids behind every value, and find vectors or table members.",
            "scope": "global",
            "inputs": ["mode", "preset", "province", "vector", "table", "filters", "date_range", "query"],
            "steps": ["Choose a view: series for a preset or vector, find to search a table's members for vectors, cube to list a table's dimensions, presets for the starting points.", "Pick a preset and province, or enter a vector id such as v41690973, or a table number such as 14-10-0287 with member filters like 'Sex = Females; Age group = 25 to 54 years'.", "Use find with a table number and member words such as '36-10-0104 Ontario' to get the vector ids for those members.", "Read the latest value, change and year-over-year card. Gaps are shown as null, never zero, and the as-of date and table/vector ids are listed."],
        }
    if upper == "WBDA":
        return {
            "purpose": "Explore World Bank indicators and countries, showing a chart, table and latest value and rank for up to six countries, with the indicator id and source for every series.",
            "scope": "global",
            "inputs": ["mode", "indicator", "countries", "years", "start_year", "end_year", "query"],
            "steps": ["Search indicators or countries by words in the query, or enter an indicator id such as NY.GDP.MKTP.CD.", "Enter up to six ISO country codes in countries and pick a year preset (5, 10, 20, 50) or a custom start_year and end_year.", "Read the series chart, the table and the latest value and rank card. Missing years are gaps, never zero, and the indicator id and source are shown."],
        }
    if upper == "PHUB":
        return {
            "purpose": "Layout index for the six-tab analytics hub (Overview, Benchmark, Optimization, Rebased, Drawdowns, Rolling); the pane's sections read PNAV and PORT_OPT.",
            "scope": "Local tax-lot ledger only; no provider is called.",
            "inputs": ["none: the function takes no parameters (the Benchmark tab sends its benchmark to PNAV)"],
            "steps": ["Replay the local tax-lot journal to get open symbols and lots.", "Mark each hub section ready or give its reason (empty ledger, no open lots, inconsistent ledger, fewer than two symbols for optimisation).", "Render the hub pane with the tab row; each tab calls its existing engine code."],
        }
    if upper == "GEO":
        return {
            "purpose": "Geopolitical events on a world map: GDELT headlines by country, GDELT places with coordinates and optional ACLED conflict events, with country hotspots.",
            "scope": "global",
            "inputs": ["window", "category", "country", "city", "keyword"],
            "steps": [
                "Pick a window (24h, 7d, 30d), optionally a category, country, city or keyword, and Run.",
                "Countries are shaded by event count; geocoded events are markers; select a row to highlight its marker.",
                "ACLED needs SHOWME_ACLED_KEY and SHOWME_ACLED_EMAIL; without them its status says so and no events are sampled.",
            ],
        }
    if upper == "POLYD":
        return {
            "purpose": "Detail for one Polymarket market: stats, order book, outcome price history, trades, top holders and the leaderboard.",
            "scope": "global",
            "inputs": ["slug", "section", "interval", "outcome_index", "period", "order"],
            "steps": [
                "Pass the market slug (POLY's detail drawer does this) and the section to load.",
                "Each section is one keyless public call (Gamma, CLOB or Data API); a failure is reported, never filled.",
            ],
        }
    if upper == "RMAP":
        return {
            "purpose": "Relationship map of an equity: institutional and insider holders, officers, peers, approximate suppliers and customers, and recent filings.",
            "scope": "symbol",
            "inputs": ["symbol", "timeout (per-source budget, seconds)"],
            "steps": [
                "Select an equity or ETF and Run; the ticker sits at the centre of the graph.",
                "Filter node types with the chips; select a node to see its details, source and the related function.",
                "Supplier and customer links are approximate (as in SPLC); a source that is down adds no nodes.",
            ],
        }
    if upper == "TRDF":
        return {
            "purpose": "Bilateral trade for one reporter country and year from UN Comtrade: partners, balance, share, year-on-year change and HS chapters.",
            "scope": "global",
            "inputs": ["reporter", "year", "flow", "commodity", "top_n"],
            "steps": [
                "Pick a reporter (ISO3 code), a year, the flow and an optional HS 2-digit chapter, then Run.",
                "Partners are ranked by the selected flow; a missing flow or prior year is shown as a gap, never zero.",
                "Data is annual UN Comtrade public preview data, cached for 7 days; a rate-limited provider is reported as unavailable.",
            ],
            "example": {"reporter": "USA", "year": 2023, "flow": "both", "commodity": "TOTAL", "top_n": 15},
        }
    if upper == "MSENT":
        return {
            "purpose": "Market-wide sentiment dashboard: CNN and crypto Fear & Greed, VIX term structure and social buzz from Awareness.",
            "scope": "market",
            "inputs": ["history_days"],
            "steps": [
                "Run to read the CNN Fear & Greed gauge with its components and history.",
                "Read the crypto Fear & Greed gauge, the VIX term structure and the social buzz movers.",
                "Null sections mean Awareness has no value yet; no default gauge is shown.",
            ],
            "example": {"history_days": 90},
        }
    if upper == "SOSC":
        return {
            "purpose": "News and social sentiment for one symbol: FinBERT news series, Reddit buzz rank and GDELT tone from Awareness.",
            "scope": "symbol",
            "inputs": ["symbol", "window"],
            "steps": [
                "Pick a symbol and a window (1d, 7d or 30d), then Run.",
                "Read the news sentiment series and summary (mean, momentum, dispersion) with the scored headlines.",
                "Compare with the Reddit buzz rank and the GDELT tone line; empty sections mean Awareness has no data yet.",
            ],
            "example": {"symbol": "NVDA", "window": "7d"},
        }
    if upper == "ERN":
        return {
            "purpose": "Scheduled company earnings reports with before-open or after-close timing, EPS consensus and watchlist flags.",
            "scope": "global",
            "inputs": ["from", "days", "symbols", "min_market_cap", "time_of_day"],
            "steps": [
                "Pick the start date and window in days, or keep the defaults for the next seven days.",
                "Optionally restrict to comma-separated symbols, a minimum market cap, or bmo/amc timing, then Run.",
                "Read the rows by date (largest market cap first) and the by-day counts; watchlist names are flagged.",
            ],
            "example": {"days": 7, "time_of_day": "amc"},
        }
    if upper == "IPO":
        return {
            "purpose": "IPO calendar: priced, upcoming, filed and withdrawn offerings from the Awareness calendar.",
            "scope": "global",
            "inputs": ["days_back", "days_ahead", "status"],
            "steps": [
                "Set the lookback and look-ahead windows in days, or keep the defaults (30 and 60).",
                "Optionally pick one section (priced, upcoming, filed or withdrawn), then Run.",
                "Read each section; price and deal fields appear only where the provider states them.",
            ],
            "example": {"days_back": 30, "days_ahead": 60},
        }
    if upper == "CACS":
        return {
            "purpose": "Market-wide dividend and split calendar by ex-date: US from Zacks, Borsa Istanbul from KAP, from the Awareness calendar.",
            "scope": "global",
            "inputs": ["days_ahead", "days_back", "types", "market", "min_market_cap_musd", "watchlist"],
            "steps": [
                "Set the look-ahead window in days (default 14), an optional lookback, and the types (dividend, split).",
                "Optionally pick a market (all, us or tr), a minimum market cap in USD millions, or a symbol watchlist, then Run.",
                "Read the rows by ex-date and market cap; split factors read as text (1-for-19, 3-for-2); missing values show as — (the missing sentinel).",
            ],
            "example": {"days_ahead": 14, "market": "us", "types": "dividend,split"},
        }
    if upper == "MLSIG":
        return {
            "purpose": "Train a directional classifier for one symbol and explain the feature drivers.",
            "scope": "symbol",
            "inputs": ["symbol", "range", "horizon"],
            "steps": [
                "Pick a symbol, Range, and Horizon, then Run.",
                "Read accuracy, Sharpe, model backend, signal, and feature-importance rows.",
                "Use Methodology and field dictionary to understand the target label and test split.",
            ],
            "example": {"symbol": "AAPL", "days": 365, "horizon": 1, "live": True},
        }
    if upper == "BLAK":
        return {
            "purpose": "Black-Litterman market-prior and posterior expected-return weights for a selected universe.",
            "scope": "portfolio model",
            "inputs": ["symbols", "window", "tau", "delta", "views_text", "market_caps", "live"],
            "steps": [
                "Edit Universe, Window, Tau, Delta, Views and Market caps, then Run.",
                "Views: SYMBOL:percent is an absolute annual return (AAPL:8); LONG>SHORT:percent is a relative view (AAPL>SPY:2).",
                "Market caps: optional SYMBOL:USD overrides (AAPL:3900000000000) for the cap weights; blank uses provider market caps.",
                "Rows compare market weight, prior return, posterior return, and the long-only optimal weight by symbol; optimal_weight_unconstrained shows the raw solution.",
                "A malformed tau, delta, view or market cap is refused with input_error rather than replaced by a default.",
            ],
            "example": {"symbols": ["AAPL", "MSFT", "NVDA"], "window": "1Y", "views_text": "AAPL:8, AAPL>MSFT:2", "live": True},
        }
    if upper == "BMTX":
        return {
            "purpose": "Backtest matrix across a selected symbol universe and strategy set.",
            "scope": "portfolio model",
            "inputs": ["symbols", "range", "strategy"],
            "steps": [
                "Edit Universe, Range, and Strategy; All runs the strategy-by-symbol matrix.",
                "Inspect the heatmap and top rows ranked by Sharpe/total return.",
                "Use Methodology/field dictionary for metric definitions and fee assumptions.",
            ],
            "example": {"symbols": ["SPY", "QQQ", "AAPL"], "strategies": ["sma_crossover", "rsi_meanrev"], "days": 365, "live": True},
        }
    if upper == "BTFW":
        return {
            "purpose": "Single-symbol walk-forward strategy backtest with an equity curve.",
            "scope": "symbol",
            "inputs": ["symbol", "range", "strategy"],
            "steps": [
                "Pick symbol, Range, and Strategy, then Run.",
                "Use the dated equity curve plus Sharpe, return, drawdown, and trade rows.",
                "Use Advanced only for fees, cash, warmup, or shorting overrides.",
            ],
            "example": {"symbol": "AAPL", "strategy": "sma_crossover", "days": 365, "live": True},
        }
    if upper == "BTUNE":
        return {
            "purpose": "Hyperparameter sweep for one backtest strategy and symbol.",
            "scope": "symbol",
            "inputs": ["symbol", "range", "strategy"],
            "steps": [
                "Pick symbol, Range, and Strategy, then Run.",
                "Read best-by-Sharpe/return/Calmar cards and the parameter heatmap/table.",
                "Use Advanced only for a custom grid.",
            ],
            "example": {"symbol": "AAPL", "strategy": "sma_crossover", "days": 365, "live": True},
        }
    if upper == "GEX":
        return {
            "purpose": "Per-strike dealer gamma exposure, gamma flip, call wall, and put wall.",
            "scope": "symbol",
            "inputs": ["symbol", "live_options", "max_expiries"],
            "steps": [
                "Select an optionable equity symbol from the Symbol control.",
                "Run to fetch option open interest and chart dealer GEX by strike.",
                "Read Methodology/field rows for the Black-Scholes gamma equation and exposure convention.",
            ],
        }
    if upper == "HVT":
        return {
            "purpose": "Historical realized-volatility windows and rolling volatility history.",
            "scope": "symbol",
            "inputs": ["symbol", "range"],
            "steps": [
                "Select a symbol and Range, then Run.",
                "The chart uses rolling annualized realized volatility over dated close-to-close returns.",
                "Rows show the formula, sample count, and 30/60/90/selected-window volatility.",
            ],
        }
    if upper == "IVOL":
        return {
            "purpose": "Live implied-volatility surface by expiry, strike, and option type.",
            "scope": "symbol",
            "inputs": ["symbol", "max_expiries"],
            "steps": [
                "Select an optionable equity or ETF and Run.",
                "The heatmap uses impliedVolatility rows from live option chains.",
                "Rows include expiry, strike, CALL/PUT, moneyness, volume, and open interest.",
            ],
        }
    if upper == "OMON":
        return {
            "purpose": "Option monitor for a selected expiry with bid/ask/mid, IV, volume, and open interest.",
            "scope": "symbol",
            "inputs": ["symbol", "expiry"],
            "steps": [
                "Select an optionable equity or ETF and Run.",
                "The first listed expiry is selected by default; Advanced can override expiry.",
                "Rows flatten CALL/PUT contracts into a chain table and IV heatmap.",
            ],
        }
    if upper == "SWPM":
        return {
            "purpose": "Price a fixed-vs-floating interest-rate swap on a curve bootstrapped from FRED Treasury par yields.",
            "scope": "global",
            "inputs": ["notional", "tenor_years", "fixed_rate_pct", "direction", "fixed_frequency", "float_frequency", "use_sofr"],
            "steps": [
                "Set notional, tenor and side; leave the fixed rate empty to read the par swap rate only.",
                "Run: the curve is bootstrapped from DGS1MO..DGS30 (a Treasury proxy, not a dealer OIS curve).",
                "Read swap value, par rate, leg PVs, DV01 and the cash-flow schedules.",
            ],
        }
    if upper == "CDSW":
        return {
            "purpose": "Value a single-name CDS from a quoted flat spread and recovery rate using a flat hazard model.",
            "scope": "global",
            "inputs": ["spread_bps", "recovery_pct", "coupon_bps", "maturity_years", "notional"],
            "steps": [
                "Enter the market spread and recovery (both required; nothing is filled in for you).",
                "Run: the hazard rate is calibrated on the same Treasury discount curve SWPM uses.",
                "Read upfront, risky PV01, par spread, hazard rate and the survival curve.",
            ],
        }
    if upper == "PNAV":
        return {
            "purpose": "Daily portfolio NAV and cash-flow-adjusted TWR from the local tax-lot ledger, against a benchmark.",
            "scope": "portfolio",
            "inputs": ["benchmark", "account", "mc_horizon", "mc_seed"],
            "steps": [
                "Record buys and sells with LOTS so the local tax-lot ledger holds your trades.",
                "Choose a benchmark and Run. Days with a held symbol but no price are shown as gaps, never zeros.",
                "The Monte Carlo tab is a labelled simulation of future outcomes, not history.",
            ],
        }
    steps: list[str] = []
    inputs: list[str] = []
    if symbol_required:
        inputs.append("symbol")
        steps.append("Select a compatible market symbol from the function header.")
    elif category.lower() == "portfolio":
        inputs.append("local portfolio state")
        steps.append("Uses the local Application Support portfolio unless Advanced overrides are provided.")
    else:
        inputs.append("query/params when needed")
        steps.append("Run with the default live profile, then open Advanced only for explicit overrides.")
    if category.lower() == "news":
        steps.append("Use limit and query controls to tighten relevance; critical alerts are flagged by importance_score.")
    elif category.lower() in {"chart", "equity", "fx", "commodity", "bond"}:
        steps.append("Use Live for normal provider calls; Deep enables slower provider paths when available.")
    elif category.lower() == "portfolio":
        steps.append("Check sources and warnings; empty portfolios need positions before risk metrics are meaningful.")
    steps.append("If a provider is unavailable, the status panel shows the exact next action instead of hiding the error.")
    return {
        "purpose": description or f"{name} function.",
        "scope": scope,
        "asset_classes": classes,
        "inputs": inputs,
        "steps": steps,
        "example": _usage_example_params(upper, category, classes),
    }


def _usage_example_params(code: str, category: str, asset_classes: list[str]) -> dict[str, Any]:
    asset = "CRYPTO" if "CRYPTO" in asset_classes else "EQUITY" if "EQUITY" in asset_classes else (asset_classes[0] if asset_classes else "")
    symbol = {
        "CRYPTO": "BTCUSDT",
        "EQUITY": "AAPL",
        "ETF": "SPY",
        "FX": "EURUSD",
        "COMMODITY": "GC=F",
        "INDEX": "^GSPC",
        "BOND": "US10Y",
    }.get(asset, "AAPL")
    if code in SYMBOL_ROUTE_CODES or category.lower() in SYMBOL_ROUTE_CATEGORIES:
        return {"symbol": symbol, "asset_class": asset or default_asset_class_name(symbol), "live": True}
    if category.lower() == "news":
        return {"query": "bitcoin" if asset == "CRYPTO" else "market news", "limit": 10, "live": True}
    if category.lower() == "portfolio":
        return {"live": True, "days": 45, "max_positions": 10}
    return {"live": True}


def _listed_company_symbol(raw: str, upper: str) -> str | None:
    """Ticker of a listed company named by ``raw`` (a ticker or its name).

    Uses the listed-company directory only when it is already in memory
    or on disk — this runs on routing hot paths and must not start a
    download. The symbol-box routes load it (off the event loop) first.
    """
    try:
        from showme.symbol_directory import get_directory

        directory = get_directory()
        if not directory.ensure_loaded(allow_network=False):
            return None
        entry = directory.lookup(upper) or directory.resolve_name(raw)
    except Exception:  # noqa: BLE001 — the directory is advisory
        return None
    return entry.ticker if entry is not None else None


def _canonical_route_symbol(symbol: Any, requested_asset_class: Any = None) -> str:
    raw = str(symbol or "").strip()
    if not raw:
        return ""
    requested = str(requested_asset_class or "").strip().upper()
    if requested in {"", "CRYPTO"}:
        if not requested:
            # A coin on the static table or an explicit pair wins. Otherwise
            # a listed company (by ticker or by name: "tesla") is decided
            # here, BEFORE coin-name discovery — exchanges list equity
            # perpetuals, so discovery would answer "tesla" with TSLAUSDT.
            static = resolve_crypto_symbol_alias(raw, allow_network=False)
            if static == compact_symbol(raw):
                listed = _listed_company_symbol(raw, static)
                if listed:
                    return listed
        resolved = resolve_crypto_symbol_alias(raw, allow_network=True)
        if resolved:
            return resolved.strip().upper()
    return raw.upper()


# Awareness-backed functions: routed calls pass only caller-supplied query/limit/days/symbols/
# universe/news_timeout (see _route_function_params), including per-code probe values.
AWARENESS_CODES = frozenset({
    "TOP", "NI", "CN", "NALRT", "NSE", "SOSC", "MSENT", "CACS",
    "ECO", "MEET", "EVTS", "DVD", "CACT", "TRDH", "ERN", "IPO",
})
# Route policy for /api/fn. The agent-probe base (_agent_probe_base) asks
# for a small, fast, peer-group result. Those values are not the caller's
# choice: on the route they must never replace a function's own default for
# the window, result size, universe or text query (the audit found limit 6,
# days 120, the peer list and the news query silently overriding GMM, SECF,
# BQL, READ, FXH, PCAS, ICX and others). Per-code values set in
# _agent_code_params and anything the caller sends still apply.
_PROBE_ONLY_KEYS = ("limit", "days", "range", "interval", "query", "topic", "symbols")
_PROBE_TIMEOUT_KEYS = (
    "timeout", "quote_timeout", "news_timeout", "sec_timeout", "yfinance_timeout",
    "finnhub_timeout", "fred_timeout", "damodaran_timeout",
)
# Functions that own their fetch budget: the generic 3 s probe cap undercut
# GMM's 12 s World Bank budget (GMM#5) and dropped PCAS positions whose
# history needed longer than 3 s (PCAS#1).
_OWN_FETCH_BUDGET_CODES = frozenset({"GMM", "PCAS"})
# Codes whose routed inputs keep the legacy probe values. Empty: the Awareness
# news/calendar codes adopted this policy at the 2026-11-08 catch-up merge, and
# AWARENESS_CODES below also drops their per-code probe query/limit values.
_LEGACY_PROBE_ROUTE_CODES: frozenset[str] = frozenset()
# Envelope keys the route derives for every call; they are reported through
# __explicit_symbol / defaultedInputs, not as route defaults.
_ROUTE_ENVELOPE_KEYS = frozenset({"symbol", "asset_class"})


def _truthy_flag(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return value != 0
    return str(value or "").strip().lower() in {"1", "true", "yes", "y", "on"}


def _route_function_params(code: str, params: dict[str, Any]) -> dict[str, Any]:
    merged = dict(params)
    entry = _function_entry_for_code(code)
    # A visible topic/search field must not be silently converted into a
    # ticker. NI/TLDR/TOP/BRIEF/READ use topic/query text as text, while
    # symbol-first panes send an explicit ``symbol`` key.
    topic_is_symbol = code.upper() not in {"NI", "TLDR", "TOP", "BRIEF", "READ", "AV"}
    explicit_symbol = bool(merged.get("symbol") or (topic_is_symbol and merged.get("topic")))
    raw_symbol = str(
        merged.get("symbol")
        or (merged.get("topic") if topic_is_symbol else None)
        or _default_route_symbol(entry)
    ).strip()
    symbol = _canonical_route_symbol(raw_symbol, merged.get("asset_class"))
    asset_class = default_asset_class_name(symbol, merged.get("asset_class"))
    candidate = {"symbol": symbol, "asset_class": asset_class}
    defaults = _agent_probe_base(entry, candidate)
    code_values, code_drop = _agent_code_params(entry, candidate)
    for key in code_drop:
        defaults.pop(key, None)
    defaults.update(code_values)
    upper_code = code.upper()
    if upper_code not in _LEGACY_PROBE_ROUTE_CODES:
        dropped = list(_PROBE_ONLY_KEYS)
        if upper_code in _OWN_FETCH_BUDGET_CODES:
            dropped.extend(_PROBE_TIMEOUT_KEYS)
        for key in dropped:
            if key not in merged and key not in code_values:
                defaults.pop(key, None)
    if _truthy_flag(merged.get("reference")) and "live" not in merged:
        # CSRC#4: a caller asking for reference data must not be overruled by
        # the probe's live=True.
        defaults.pop("live", None)
    defaults.update(_standalone_function_defaults(code))
    defaults.update(merged)
    if code.upper() == "PORT_OPT":
        # The agent peer profile injects days=120, a peer universe, live=True
        # and news-style keys. PORT_OPT must apply its own handler defaults
        # (3-year lookback, ETF universe, live off), so only caller params pass.
        defaults = dict(merged)
    if code.upper() in {"GP", "HP", "TECH", "CHGS"} and merged.get("range") and "days" not in merged:
        ranged_days = _days_from_range(merged.get("range"))
        if ranged_days is not None:
            defaults["days"] = ranged_days
    if code.upper() == "TECH":
        # wc1-g33 (TECH#4): the generic agent profile injects limit=6 and
        # days=120 for every route. TECH reads limit as its visible-bar tail,
        # so an injected 6 clamped the pane to 60 bars over 3 months, while
        # its manifest window is 365 days and 1000 bars. Drop only the injected
        # values; a caller-supplied limit/days/range still wins.
        if "limit" not in merged:
            defaults.pop("limit", None)
        # An unrecognised caller range (no days mapping) must not keep the
        # injected 120 days either; only a recognised range sets days.
        if "days" not in merged and _days_from_range(merged.get("range")) is None:
            defaults.pop("days", None)
    if code.upper() == "FRH" and "symbols" not in merged:
        defaults.pop("symbols", None)
    if code.upper() == "MOSS" and not (merged.get("universe") or merged.get("symbols")):
        # The generic agent profile injects a 3-5 name peer list into
        # ``symbols``; without an explicit caller-supplied universe/symbols
        # MOSS must scan its FULL default cross-asset universe instead of
        # being silently restricted to the route's peer group.
        defaults.pop("symbols", None)
    if code.upper() in AWARENESS_CODES:
        # Awareness-backed functions: the generic agent profile's query/limit/days/symbols
        # defaults are not filters the user asked for (they silently narrowed TOP to six
        # crypto headlines and ERN to a three-name peer group). Only caller-supplied values
        # reach these handlers; the explicit ``symbol`` is still routed as before.
        for key in ("query", "limit", "days", "symbols", "universe", "news_timeout"):
            if key not in merged:
                defaults.pop(key, None)
    if code.upper() == "FXGO" and not merged.get("symbols"):
        # The FX agent peer group (EURUSD/GBPUSD/USDJPY) is injected into
        # ``symbols`` for every FX route. FXGO must not read it as a board
        # request (it would shrink the 10-pair default board to three rows),
        # so only a caller-supplied ``symbols`` reaches the function.
        defaults.pop("symbols", None)
    if code.upper() == "MEET" and not merged.get("symbols"):
        # MEET's ``symbols`` means user-followed tickers (own UI section +
        # symbol feeds). The agent peer default (BTC/ETH/SOL) would fan out
        # a crypto-group fetch plus three sequential per-symbol Yahoo feeds
        # nobody asked for — worst case ~32 s serial against the 14 s
        # function timeout. Drop it when the caller sent none.
        defaults.pop("symbols", None)
    if code.upper() == "RPAR":
        # RPAR reads its own lookback (``days``, default 504), its universe
        # (``symbols`` or the manifest name ``universe``) and method/risk/live
        # controls. The generic route injects a 120-day window, the agent peer
        # group and news-style fields into every call; caller values win, but
        # injected values must not replace RPAR's own defaults or the universe.
        for key in ("query", "topic", "limit", "range", "interval"):
            if key not in merged:
                defaults.pop(key, None)
        if "days" not in merged:
            defaults.pop("days", None)
        if not merged.get("symbols"):
            defaults.pop("symbols", None)
            if not merged.get("universe") and "symbol" not in merged:
                defaults.pop("symbol", None)
    if code.upper() == "TLDR" and not merged.get("symbols"):
        # TLDR's ``symbols`` is the caller's watchlist. The generic agent peer
        # group (BTC/ETH/SOL for crypto routes) must not stand in for the
        # user's holdings: with no list sent, TLDR ranks PortfolioState itself.
        defaults.pop("symbols", None)
    if code.upper() == "BLAK" and "days" not in merged:
        # BLAK#1: the generic agent profile injects a 120-day window (range 3M),
        # which silently replaced the seeded 1Y lookback and left the prior on
        # about 83 observations. BLAK owns its window (blak.py _WINDOW_DAYS), so
        # the injected days is dropped unless the caller sent its own days; a
        # caller ``window`` (the pane always sends one) then selects the lookback.
        defaults.pop("days", None)
        if "range" not in merged:
            defaults.pop("range", None)
    if code.upper() == "ICX" and not merged.get("index"):
        # ICX#3: the probe's index default (SPX) sent every routed call down
        # the index path, so a caller's sector (or a sector-name query) was
        # never read. Without an explicit index the handler decides: a known
        # index code in query selects the index, anything else is a sector.
        defaults.pop("index", None)
    if code.upper() == "TRQA" and defaults.get("query") and not merged.get("questions"):
        defaults["questions"] = [str(defaults["query"]).strip()]
    if code.upper() == "SAT" and defaults.get("days") and not (merged.get("date_from") or merged.get("date_to")):
        try:
            horizon = max(1, min(int(defaults.get("days") or 7), 365))
        except Exception as exc:  # noqa: BLE001
            # QA-fix: log so a bad caller-supplied ``days`` falls back to 7
            # observably rather than silently.
            LOG.debug("SAT horizon coerce failed: %s; defaulting to 7", exc)
            horizon = 7
        today = datetime.now(timezone.utc).date()
        defaults["date_from"] = (today - timedelta(days=horizon)).isoformat()
        defaults["date_to"] = today.isoformat()
    if explicit_symbol or _route_uses_symbol(entry):
        defaults["symbol"] = _canonical_route_symbol(
            defaults.get("symbol") or symbol,
            defaults.get("asset_class") or asset_class,
        )
        defaults["asset_class"] = default_asset_class_name(
            defaults["symbol"],
            defaults.get("asset_class") or asset_class,
        )
    else:
        defaults.pop("symbol", None)
        if topic_is_symbol:
            defaults.pop("topic", None)
        defaults.pop("asset_class", None)
    if code.upper() == "MOST" and merged.get("asset_class"):
        defaults["asset_class"] = str(merged["asset_class"]).strip()
    if code.upper() == "GRAB":
        # GRAB reads only its own inputs (target/url, recipient/to, send) and
        # takes its own defaults internally. The generic agent defaults (news
        # query, peer symbols, limit, timeouts) must not reach it, or the
        # envelope inputEcho shows values the handler never used (GRAB#3).
        defaults = {key: value for key, value in defaults.items() if key in merged}
    if code.upper() == "ALRT":
        # ALRT#6: ALRT reads only its own inputs (condition, symbol/field/direction/
        # threshold, id, cooldown, actions, recipients, note). The generic agent
        # defaults (news query, peer symbols, limit, days, range) must not reach it,
        # or the envelope inputEcho shows values the handler never used.
        defaults = {key: value for key, value in defaults.items() if key in merged}
    defaults["__explicit_symbol"] = explicit_symbol
    # Keys the route filled in that the caller did not send. The envelope
    # reports them as routeDefaults and keeps them out of inputEcho, so the
    # echo shows only what was asked for (SECF#2, ISIN#7, OVME#1).
    defaults["__route_defaults"] = sorted(
        key for key in defaults
        if key not in merged and not key.startswith("__") and key not in _ROUTE_ENVELOPE_KEYS
    )
    return defaults


def _function_code_supports_asset(code: str, asset_class: str) -> bool:
    registry_mod = _safe_import("showme.engine.core.base_function")
    if registry_mod is None:
        return True
    cls = registry_mod.FunctionRegistry.get(code.upper())
    if cls is None:
        return True
    supported = tuple(getattr(cls, "asset_classes", ()) or ())
    if not supported:
        return True
    requested = str(asset_class or "").upper()
    return any(str(getattr(item, "value", item)).upper() == requested for item in supported)


def _agent_symbol_bias(symbol: str) -> float:
    # Stable, tiny tiebreaker so equal asset-class probes do not collapse into identical scores.
    total = sum(ord(ch) for ch in symbol.upper())
    return ((total % 17) - 8) / 100.0


def _agent_local_profile(symbol: str, asset_class: str) -> dict[str, float | str]:
    backend, accuracy, sharpe = AGENT_LOCAL_SIGNAL_PROFILES.get(
        asset_class,
        ("cross_asset_proxy", 0.52, 0.2),
    )
    bias = _agent_symbol_bias(symbol)
    base_return = {
        "CRYPTO": 0.082,
        "EQUITY": 0.046,
        "ETF": 0.032,
        "FX": 0.018,
        "COMMODITY": 0.036,
        "INDEX": 0.028,
        "BOND": 0.014,
    }.get(asset_class, 0.025)
    base_risk = {
        "CRYPTO": 0.18,
        "EQUITY": 0.115,
        "ETF": 0.085,
        "FX": 0.055,
        "COMMODITY": 0.13,
        "INDEX": 0.095,
        "BOND": 0.045,
    }.get(asset_class, 0.1)
    return {
        "backend": backend,
        "accuracy": _clamp(accuracy + bias * 0.12, 0.49, 0.64),
        "sharpe": _clamp(sharpe + bias * 0.9, -0.2, 1.2),
        "expected_return": _clamp(base_return + bias * 0.04, -0.05, 0.18),
        "drawdown_pct": _clamp(base_risk * 42 - bias * 8, 1.0, 35.0),
        "volatility_pct": _clamp(base_risk * 100 + bias * 12, 2.0, 35.0),
        "momentum_score": _clamp(58 + bias * 90, 35, 82),
        "risk_score": _clamp(base_risk * 100 - bias * 12, 2.0, 35.0),
    }


def _agent_probe_data_for_code(
    code: str,
    symbol: str,
    asset_class: str,
    profile: dict[str, float | str],
) -> dict[str, Any]:
    common = {
        "symbol": symbol,
        "asset_class": asset_class,
        "probe_mode": "agent_fast_probe",
        "methodology": "Deterministic local probe used only to rank candidates quickly before optional live function execution.",
    }
    sharpe = float(profile["sharpe"])
    expected_return = float(profile["expected_return"])
    drawdown_pct = float(profile["drawdown_pct"])
    volatility_pct = float(profile["volatility_pct"])
    momentum_score = float(profile["momentum_score"])
    risk_score = float(profile["risk_score"])
    if code in {"BTFW", "BMTX"}:
        return {
            **common,
            "strategy": "buy_and_hold_probe" if code == "BTFW" else "strategy_matrix_probe",
            "total_return": expected_return,
            "strategy_sharpe": sharpe,
            "max_drawdown_pct": drawdown_pct,
            "win_rate": _clamp(0.51 + sharpe / 12, 0.42, 0.64),
            "signal": "positive_walk_forward" if sharpe > 0.25 else "neutral_walk_forward",
        }
    if code == "BTUNE":
        return {
            **common,
            "best_sharpe": sharpe + 0.08,
            "best_return": expected_return * 1.15,
            "calmar": expected_return / max(drawdown_pct / 100, 0.01),
            "max_drawdown_pct": drawdown_pct,
            "signal": "positive_tuning" if sharpe > 0.25 else "neutral_tuning",
        }
    if code == "PVAR":
        return {
            **common,
            "marginal_var_pct": risk_score / 2,
            "component_risk_pct": risk_score,
            "downside_risk_pct": drawdown_pct,
            "signal": "risk_watch" if risk_score > 18 else "positive_risk_profile",
        }
    if code == "MOSS":
        return {
            **common,
            "momentum_score": momentum_score,
            "realized_volatility_pct": volatility_pct,
            "liquidity_score": _clamp(72 + _agent_symbol_bias(symbol) * 60, 42, 88),
            "signal": "positive_activity" if momentum_score >= 55 else "neutral_activity",
        }
    if code in {"CN", "NI", "NALRT"}:
        return {
            **common,
            "relevance_score": _clamp(68 + _agent_symbol_bias(symbol) * 70, 35, 88),
            "importance_score": _clamp(58 + _agent_symbol_bias(symbol) * 55, 30, 82),
            "sentiment": "bullish" if sharpe > 0.25 else "neutral",
            "signal": "positive_news_flow" if sharpe > 0.25 else "neutral_news_flow",
        }
    return common


def _agent_payload_score(code: str, payload: dict[str, Any]) -> dict[str, Any]:
    data = payload.get("data")
    warnings = payload.get("warnings") if isinstance(payload.get("warnings"), list) else []
    metadata = payload.get("metadata") if isinstance(payload.get("metadata"), dict) else {}
    signals: list[dict[str, Any]] = []
    _collect_agent_signals(data, "", signals, 0)
    if not signals:
        score = 0.0
        confidence = 0.12
    else:
        score = _clamp(sum(s["score"] for s in signals) / len(signals), -1.0, 1.0)
        confidence = _clamp(0.22 + min(len(signals), 10) * 0.07, 0.0, 1.0)
    if metadata.get("fallback"):
        confidence *= 0.55
    if warnings:
        confidence *= 0.75
        score -= min(len(warnings), 5) * 0.025
    top = sorted(signals, key=lambda s: abs(float(s["score"])), reverse=True)[:5]
    return {
        "code": code,
        "score": round(_clamp(score, -1.0, 1.0), 4),
        "confidence": round(confidence, 4),
        "signal_count": len(signals),
        "signals": top,
        "fallback": bool(metadata.get("fallback")),
    }


def _port_opt_agent_payload(entry: FunctionIndexEntry, candidate: dict[str, str]) -> dict[str, Any]:
    """Explicit not-applicable state for PORT_OPT on a single agent candidate."""
    return {
        "code": entry.code.upper(),
        "instrument": {
            "symbol": candidate["symbol"].upper(),
            "asset_class": candidate["asset_class"].upper(),
        },
        "data": {
            "status": "not_applicable",
            "reason": AGENT_PORT_OPT_NOT_APPLICABLE_REASON,
            "next_actions": ["Run PORT_OPT directly with symbols for a universe of at least two assets."],
        },
        "metadata": {
            "fallback": True,
            "degraded": True,
            "agent_probe": True,
            "not_applicable": True,
        },
        "fetched_at": datetime.now(timezone.utc).isoformat(),
        "sources": [],
        "warnings": [],
        "elapsed_ms": None,
    }


def _agent_probe_payload(
    entry: FunctionIndexEntry,
    candidate: dict[str, str],
    params: dict[str, Any],
    native_asset_match: bool,
) -> dict[str, Any]:
    if entry.code.upper() == "PORT_OPT":
        return _port_opt_agent_payload(entry, candidate)
    if entry.code.upper() not in AGENT_LOCAL_SIGNAL_CODES or not native_asset_match:
        reason = (
            AGENT_UNMEASURED_PROBE_REASON
            if entry.code.upper() in AGENT_UNMEASURED_PROBE_CODES
            else "agent nonblocking probe"
        )
        payload = fallback_function_payload(entry.code, params, reason, "agent_probe")
        payload["metadata"] = {
            **payload.get("metadata", {}),
            "agent_probe": True,
            "native_asset_match": native_asset_match,
        }
        return payload

    asset_class = candidate["asset_class"].upper()
    symbol = candidate["symbol"].upper()
    profile = _agent_local_profile(symbol, asset_class)
    payload = {
        "code": entry.code.upper(),
        "instrument": {"symbol": symbol, "asset_class": asset_class},
        "data": _agent_probe_data_for_code(entry.code.upper(), symbol, asset_class, profile),
        "metadata": {
            "agent_probe": True,
            "native_asset_match": native_asset_match,
            "local_signal_model": True,
        },
        "fetched_at": datetime.now(timezone.utc).isoformat(),
        "sources": ["agent_fast_probe"],
        "warnings": [],
        "elapsed_ms": None,
    }
    return normalize_function_contract(entry.code, params, payload)


def _collect_agent_signals(value: Any, path: str, out: list[dict[str, Any]], depth: int) -> None:
    if depth > 6 or len(out) >= 80:
        return
    if isinstance(value, dict):
        for key, child in value.items():
            next_path = f"{path}.{key}" if path else str(key)
            _collect_agent_signals(child, next_path, out, depth + 1)
        return
    if isinstance(value, list):
        for idx, child in enumerate(value[:12]):
            _collect_agent_signals(child, f"{path}[{idx}]", out, depth + 1)
        return
    if isinstance(value, str):
        signal = _agent_text_signal(path, value)
    elif isinstance(value, int | float) and not isinstance(value, bool):
        signal = _agent_numeric_signal(path, float(value))
    else:
        signal = None
    if signal is not None:
        out.append(signal)


def _agent_text_signal(path: str, value: str) -> dict[str, Any] | None:
    text = value.strip().lower()
    if not text or "not_applicable" in text or "provider_unavailable" in text:
        return None
    positive = ("buy", "long", "bullish", "outperform", "positive", "strong")
    negative = ("sell", "short", "bearish", "underperform", "negative", "weak")
    score = 0.0
    if any(term in text for term in positive):
        score += 0.45
    if any(term in text for term in negative):
        score -= 0.45
    if score == 0.0:
        return None
    return {"path": path, "value": value[:80], "score": round(_clamp(score, -1.0, 1.0), 4)}


def _agent_numeric_signal(path: str, value: float) -> dict[str, Any] | None:
    if not math.isfinite(value):
        return None
    key = path.lower()
    leaf = key.rsplit(".", 1)[-1].split("[", 1)[0]
    compact_key = leaf.replace("_", "").replace("-", "")
    if any(term in compact_key for term in AGENT_IGNORE_TERMS):
        return None
    is_positive = any(term in leaf for term in AGENT_POSITIVE_TERMS)
    is_negative = any(term in leaf for term in AGENT_NEGATIVE_TERMS)
    if not is_positive and not is_negative:
        return None
    magnitude = _agent_scale_numeric(leaf, value)
    if is_negative and not is_positive:
        score = -abs(magnitude)
    elif is_positive and is_negative:
        score = magnitude * 0.35
    else:
        score = magnitude
    return {
        "path": path,
        "value": round(value, 6),
        "score": round(_clamp(score, -1.0, 1.0), 4),
    }


def _agent_scale_numeric(key: str, value: float) -> float:
    if "accuracy" in key:
        return (value - 0.5) * 4 if 0 <= value <= 1 else (value - 50) / 25
    if "sharpe" in key:
        return value / 3
    if "confidence" in key:
        return (value * 2 - 1) if 0 <= value <= 1 else (value - 50) / 50
    if "score" in key:
        return (value - 50) / 50 if 0 <= value <= 100 else value / 10
    if "pct" in key or "percent" in key:
        return value / 20
    if "yield" in key or "growth" in key or "return" in key or "alpha" in key:
        return value * 5 if abs(value) <= 1 else value / 20
    if "fair_value" in key or "upside" in key:
        return value / 100 if abs(value) > 1 else value
    return value / 100


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, value))


async def _run_best_symbol_agent(request: dict[str, Any]) -> dict[str, Any]:
    candidates = _parse_agent_candidates(request.get("candidates") or request.get("symbols"))
    max_candidates = int(request.get("max_candidates") or 8)
    max_candidates = max(1, min(max_candidates, 12))
    candidates = candidates[:max_candidates]
    requested_codes = {
        str(code).upper()
        for code in (request.get("function_codes") or [])
        if str(code).strip()
    }
    entries = [
        entry for entry in _load_function_index()
        if not requested_codes or entry.code.upper() in requested_codes
    ]
    per_function_timeout = float(request.get("per_function_timeout") or 12)
    per_function_timeout = _clamp(per_function_timeout, 2, 30)
    execute_functions = bool(request.get("execute_functions") or request.get("live_functions"))
    started_at = datetime.now(timezone.utc)
    candidate_reports: list[dict[str, Any]] = []

    for candidate in candidates:
        function_rows: list[dict[str, Any]] = []
        weighted_score = 0.0
        total_weight = 0.0
        pass_count = 0
        fail_count = 0
        fallback_count = 0
        for entry in entries:
            params = _agent_function_params(entry, candidate)
            start = time.perf_counter()
            status = "pass"
            reason = ""
            payload: dict[str, Any]
            native_asset_match = _function_code_supports_asset(entry.code, candidate["asset_class"])
            if entry.code.upper() == "PORT_OPT":
                # Not applicable to one candidate: never executed, no score.
                status = "not_applicable"
                reason = AGENT_PORT_OPT_NOT_APPLICABLE_REASON
                payload = _port_opt_agent_payload(entry, candidate)
            elif execute_functions:
                try:
                    result = await asyncio.wait_for(
                        _execute_showme_function(entry.code, params),
                        timeout=per_function_timeout,
                    )
                    if hasattr(result, "to_dict"):
                        payload = sanitize_function_payload(
                            entry.code,
                            params,
                            json_safe(result.to_dict()),
                        )
                    elif isinstance(result, dict):
                        payload = sanitize_function_payload(entry.code, params, json_safe(result))
                    else:
                        payload = sanitize_function_payload(
                            entry.code,
                            params,
                            json_safe({"code": entry.code, "data": result}),
                        )
                except Exception as exc:  # noqa: BLE001
                    # HNT-01: the failure path must mark the row "fail" —
                    # "pass" here inflated pass_count and let fallback
                    # payloads earn full ranking weight in live mode.
                    status = "fail"
                    reason = str(exc) or type(exc).__name__
                    payload = fallback_function_payload(entry.code, params, reason, type(exc).__name__)
            else:
                reason = "agent nonblocking probe"
                payload = _agent_probe_payload(entry, candidate, params, native_asset_match)
            elapsed_ms = int((time.perf_counter() - start) * 1000)
            score = _agent_payload_score(entry.code, payload)
            if score["fallback"]:
                fallback_count += 1
            if status == "pass":
                pass_count += 1
            elif status == "fail":
                fail_count += 1
            if score["signal_count"] > 0:
                weight = 0.2 + min(int(score["signal_count"]), 8) * 0.1
                weight *= max(float(score["confidence"]), 0.05)
                if not native_asset_match:
                    weight *= 0.18
                if status != "pass":
                    weight *= 0.25
                weighted_score += float(score["score"]) * weight
                total_weight += weight
            function_rows.append({
                "code": entry.code,
                "category": entry.category,
                "status": status,
                "reason": reason,
                "score": score["score"],
                "confidence": score["confidence"],
                "signal_count": score["signal_count"],
                "fallback": score["fallback"],
                "native_asset_match": native_asset_match,
                "elapsed_ms": elapsed_ms,
                "signals": score["signals"],
            })
        final_score = weighted_score / total_weight if total_weight else 0.0
        evidence = sorted(
            [
                row for row in function_rows
                if row["status"] == "pass" and row["signal_count"] > 0
            ],
            key=lambda row: abs(float(row["score"])) * float(row["confidence"]),
            reverse=True,
        )[:12]
        candidate_reports.append({
            "symbol": candidate["symbol"],
            "asset_class": candidate["asset_class"],
            "score": round(_clamp(final_score, -1.0, 1.0), 4),
            "pass": pass_count,
            "fail": fail_count,
            "fallback": fallback_count,
            "signal_functions": sum(1 for row in function_rows if row["signal_count"] > 0),
            "function_count": len(function_rows),
            "top_evidence": evidence,
            "functions": function_rows if request.get("include_functions") else [],
        })

    ranked = sorted(candidate_reports, key=lambda row: row["score"], reverse=True)
    completed_at = datetime.now(timezone.utc)
    return {
        "best": ranked[0] if ranked else None,
        "ranked": ranked,
        "function_count": len(entries),
        "catalog_count": len(entries) + len(AGENT_EXCLUDED_FUNCTIONS),
        "excluded_functions": AGENT_EXCLUDED_FUNCTIONS,
        "candidate_count": len(candidates),
        "started_at": started_at.isoformat(),
        "completed_at": completed_at.isoformat(),
        "elapsed_ms": int((completed_at - started_at).total_seconds() * 1000),
        "method": "all_function_symbol_agent_v3_fast_probe" if not execute_functions else "all_function_symbol_agent_v1_live",
        "methodology": "Ranks candidate symbols by aggregating scored evidence rows. Nonblocking mode uses transparent agent_fast_probe payloads for selected signal functions and fallback probes for the rest.",
    }


def _run_best_symbol_agent_blocking(request: dict[str, Any]) -> dict[str, Any]:
    return asyncio.run(_run_best_symbol_agent(request))
