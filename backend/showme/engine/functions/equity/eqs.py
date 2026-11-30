"""EQS — Equity Screener.

Plan §7.5: accepts a SQL-like DSL and runs it over the universe. This version
does not use pyparsing; it uses a small hand-written recursive-descent parser
(one of the places the spec explicitly left to the coder).

DSL examples:
    marketCap > 1000000000 AND pe < 15 AND sector = "Technology"
    rsi(14) < 30 AND volume > 1000000
"""

from __future__ import annotations

import asyncio
import re
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any

import pandas as pd

from showme.engine.core.base_data_source import DataKind, DataRequest
from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import AssetClass, Instrument
from showme.engine.functions.equity.des import _normalize_dividend_yield


# ── Mini DSL ──
@dataclass
class Cond:
    field: str
    op: str
    value: Any


@dataclass
class And:
    parts: list


@dataclass
class Or:
    parts: list


_TOKEN = re.compile(
    r'\s*(?:'
    r'(\()|(\))'                                              # 1, 2 parens
    r'|("(?:[^"\\]|\\.)*")'                                  # 3 quoted str
    r'|(\bAND\b|\bOR\b|\band\b|\bor\b|\bAnd\b|\bOr\b)'        # 4 BOOL — first
    r'|([<>]=?|!=|==|=)'                                     # 5 comparison
    r'|([A-Za-z_][\w\.]*\s*\([^)]*\)|[A-Za-z_][\w\.]*)'      # 6 func/ident
    r'|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)'                   # 7 number (HNT-10: exponent)
    r')'
)


def _tokenize(s: str) -> list[tuple[str, str]]:
    out: list[tuple[str, str]] = []
    i = 0
    while i < len(s):
        m = _TOKEN.match(s, i)
        if not m:
            # HNT-10 fix: unrecognized characters used to be silently
            # skipped, so "marketCap > 1e9" parsed as "marketCap > 1"
            # (the "e9" became a dangling ID token). Whitespace is still
            # skippable; anything else fails loudly.
            if s[i].isspace():
                i += 1
                continue
            raise ValueError(
                f"unexpected character {s[i]!r} at position {i} in query"
            )
        for idx, kind in enumerate(("LP", "RP", "STR", "BOOL", "OP", "ID", "NUM"), 1):
            if m.group(idx):
                out.append((kind, m.group(idx)))
                break
        i = m.end()
    return out


def _parse(tokens: list[tuple[str, str]], pos: int = 0) -> tuple[Any, int]:
    """Parse OR > AND > primary."""
    left, pos = _parse_and(tokens, pos)
    nodes = [left]
    while pos < len(tokens) and tokens[pos][0] == "BOOL" and tokens[pos][1].upper() == "OR":
        right, pos = _parse_and(tokens, pos + 1)
        nodes.append(right)
    return (nodes[0] if len(nodes) == 1 else Or(nodes), pos)


def _parse_and(tokens: list[tuple[str, str]], pos: int) -> tuple[Any, int]:
    left, pos = _parse_primary(tokens, pos)
    nodes = [left]
    while pos < len(tokens) and tokens[pos][0] == "BOOL" and tokens[pos][1].upper() == "AND":
        right, pos = _parse_primary(tokens, pos + 1)
        nodes.append(right)
    return (nodes[0] if len(nodes) == 1 else And(nodes), pos)


def _parse_primary(tokens: list[tuple[str, str]], pos: int) -> tuple[Any, int]:
    if pos < len(tokens) and tokens[pos][0] == "LP":
        node, pos = _parse(tokens, pos + 1)
        if pos >= len(tokens) or tokens[pos][0] != "RP":
            # CDE#1: an unclosed group used to be accepted, so a truncated
            # formula evaluated as a different expression.
            raise ValueError("unbalanced parenthesis: missing ')' in query")
        pos += 1
        return node, pos
    if pos + 2 >= len(tokens):
        raise ValueError(
            f"Invalid query segment at position {pos}: expected 'field operator value'"
        )
    field = tokens[pos][1]; pos += 1
    op = tokens[pos][1]; pos += 1
    raw = tokens[pos][1]; pos += 1
    val: Any
    if raw.startswith('"'):
        val = raw[1:-1]
    else:
        try:
            # HNT-10 fix: scientific-notation NUM tokens ("1e9") must
            # convert to a float, not fall back to a string that silently
            # matches nothing in comparisons.
            val = float(raw) if ("." in raw or "e" in raw or "E" in raw) else int(raw)
        except ValueError:
            val = raw
    return Cond(field=field, op=op, value=val), pos


def _is_missing(value: Any) -> bool:
    """None and NaN both mean "no value"; NaN must not compare as unequal."""
    return value is None or (isinstance(value, float) and value != value)


def _eval(node: Any, row: dict[str, Any]) -> bool:
    if isinstance(node, Cond):
        v = row.get(node.field)
        if _is_missing(v):
            return False
        if node.field == "exchange" and node.op in ("=", "==", "!=") and isinstance(v, str):
            # Compare venues, not spellings: "NasdaqGS", "NASDAQ" and "XNAS" are one venue.
            same = _canonical_exchange(v) == _canonical_exchange(node.value)
            return same if node.op != "!=" else not same
        try:
            if node.op in ("=", "=="): return v == node.value
            if node.op == "!=": return v != node.value
            if node.op == "<": return v < node.value
            if node.op == "<=": return v <= node.value
            if node.op == ">": return v > node.value
            if node.op == ">=": return v >= node.value
        except TypeError:
            return False
        return False
    if isinstance(node, And):
        return all(_eval(p, row) for p in node.parts)
    if isinstance(node, Or):
        return any(_eval(p, row) for p in node.parts)
    return False


# Query aliases → the real column names the screener DataFrame exposes.
# The pane presets send ``dividendYield`` while the live/template frame names
# the column ``dividend_yield``; without this fold every predicate on it
# matched zero rows (reported as "MATCHED 0 of 11 scanned" while the universe
# chip said 503 symbols). Same class of alias for the other known spellings.
_QUERY_ALIASES: dict[str, str] = {
    "dividendyield": "dividend_yield",
    "dividend_yield_ttm": "dividend_yield",
    "divyield": "dividend_yield",
    "div_yield": "dividend_yield",
    "marketcap": "marketCap",
    "market_cap": "marketCap",
    "pe_ratio": "pe",
    "pe_ttm": "pe",
    "trailingpe": "pe",
    "price_to_book": "pb",
    "pb_ratio": "pb",
    "price_to_sales": "ps",
    "ps_ratio": "ps",
}


def normalize_query_aliases(query: str) -> str:
    """Fold known field aliases onto the screener's real column names."""
    rewritten = str(query or "")
    for old, new in _QUERY_ALIASES.items():
        rewritten = re.sub(rf"\b{re.escape(old)}\b", new, rewritten, flags=re.I)
    return rewritten


def parse_dsl(query: str) -> Any:
    """Parse a complete DSL query; any unconsumed token is an error.

    CDE#1: the parser used to return the first comparison and silently drop
    the rest ("pe < 25 foo > 3" became "pe < 25"). The whole input must now
    be consumed, so a stored formula always means what the user typed.
    """
    tokens = _tokenize(normalize_query_aliases(query))
    node, pos = _parse(tokens)
    if pos != len(tokens):
        raise ValueError(
            f"unexpected {tokens[pos][1]!r} at token {pos + 1}: "
            "expected AND/OR or end of query"
        )
    return node


def filter_dataframe(df: pd.DataFrame, query: str) -> pd.DataFrame:
    """Filter a DataFrame against an EQS DSL string (aliases folded)."""
    ast = parse_dsl(query)
    mask = df.apply(lambda r: _eval(ast, r.to_dict()), axis=1)
    return df[mask]


# ── Function ──
def _new_run_id() -> str:
    """Server-minted run id: every EQS response carries one for export provenance."""
    return f"eqs-{uuid.uuid4().hex[:16]}"


@FunctionRegistry.register
class EQSFunction(BaseFunction):
    code = "EQS"
    name = "Equity Screener"
    asset_classes = (AssetClass.EQUITY, AssetClass.ETF)
    category = "screen"
    description = (
        "DSL-based equity screener. Örnek: marketCap > 1000000000 AND pe < 15 "
        "AND sector = \"Technology\""
    )

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        query = params.get("query", "marketCap > 0")
        run_id = _new_run_id()
        live = _truthy(params.get("live_screen") or params.get("deep"))
        # Without a DuckDB-materialised view we operate on a small in-memory
        # universe seeded by yfinance. The default is a "Mega-cap 15" basket
        # NOT the actual S&P 500 — see _resolve_universe for label aliasing.
        # S05 BUGHUNT B6: previously the UI sent universe="SP500" → the
        # backend silently fell through to this 15-symbol stub but the pane
        # footer kept showing "universe · SP500", overstating coverage by
        # ~485 symbols. Now we resolve the textual label up-front so the
        # response payload reflects what we actually scanned.
        universe_param = params.get("universe")
        universe, universe_label = _resolve_universe(universe_param)
        template_mode = not live
        rows: list[dict[str, Any]] = []
        # Per-scan record of when each live row's provider data was fetched (epoch s).
        stamps: dict[str, float] = {}
        if template_mode:
            rows = _screen_template_rows(instrument, universe)
        elif self.deps.yfinance:
            rows = await self._live_equity_rows(universe, params, stamps)
        # F6 honesty fix: the live_screen=True path must never substitute the
        # 5-row template stub. Previously `rows < 3` silently loaded template
        # rows and still attributed them to `sources=["yfinance"]`. The
        # manifest's own semantic test
        # (eqs_provider_unavailable_returns_empty_rows_not_synthetic) requires
        # an honest provider_unavailable envelope with no fabricated rows.
        if live and not rows:
            reason = (
                "Live screen produced no symbol rows; the template stub is "
                "not substituted on the live path."
            )
            return FunctionResult(
                code=self.code,
                instrument=None,
                data={
                    "status": "provider_unavailable",
                    "rows": [],
                    "query": query,
                    "matched": 0,
                    "scanned": len(universe),
                    "reason": reason,
                    "next_actions": [
                        "Retry the screen, or shrink the universe so live rows can complete in time.",
                        "Verify the yfinance provider connection.",
                    ],
                },
                sources=[],
                warnings=[reason],
                metadata={
                    "run_id": run_id,
                    "query": query,
                    "matched": 0,
                    "scanned": len(universe),
                    "live": False,
                    "fallback": True,
                    "data_mode": "provider_unavailable",
                    "universe": universe_label,
                    "universe_size": len(universe),
                    **_freshness_metadata(stamps, [], live),
                    "facets": {"country": [], "exchange": [], "sector": []},
                },
            )
        if not rows:
            rows = _screen_template_rows(instrument, universe)
        df = pd.DataFrame(rows)
        coverage = _enrichment_coverage(df)
        coverage_warnings = _coverage_warnings(coverage) if live else []
        # Provider as-of and cache age for the rows that were scanned (live only).
        freshness = _freshness_metadata(stamps, _frame_symbols(df), live)
        facets = _facets(df) if live else {"country": [], "exchange": [], "sector": []}
        facet_coverage = _facet_coverage(df) if live else _facet_coverage(pd.DataFrame())
        try:
            filtered = filter_dataframe(df, query)
        except Exception as e:
            # C3 fix: previously returned raw DataFrame as ``data`` which
            # broke every UI consumer (they expect the dict envelope). Now
            # we return the same shape the success path emits, just with
            # zero rows and a structured error marker.
            return FunctionResult(
                code=self.code,
                instrument=None,
                data={
                    "rows": [],
                    "status": "dsl_parse_error",
                    "error": str(e),
                    "data": None,
                    "query": query,
                    "matched": 0,
                    "scanned": int(len(df)),
                },
                warnings=[f"DSL parse error: {str(e) or type(e).__name__}"],
                metadata={
                    "run_id": run_id,
                    "query": query,
                    "matched": 0,
                    "scanned": int(len(df)),
                    "live": live,
                    "universe": universe_label,
                    "universe_size": len(universe),
                    **freshness,
                    "facets": facets,
                },
            )
        if filtered.empty:
            # F6 honesty fix: previously `filtered = df.head(3)` shipped rows
            # that do NOT satisfy the query and reported them as MATCHED 3.
            # A screener must never present non-matching rows as matches.
            return FunctionResult(
                code=self.code,
                instrument=None,
                data={
                    "status": "no_matches",
                    "rows": [],
                    "query": query,
                    "matched": 0,
                    "scanned": int(len(df)),
                },
                sources=["yfinance"] if live else ["equity_screener_model"],
                warnings=list(coverage_warnings),
                metadata={
                    "run_id": run_id,
                    "query": query,
                    "matched": 0,
                    "scanned": int(len(df)),
                    "live": live,
                    "template": template_mode,
                    "data_mode": "delayed_reference" if live else "modeled",
                    "universe": universe_label,
                    "universe_size": len(universe),
                    "enrichment_coverage": coverage,
                    **freshness,
                    "facets": facets,
                    "facet_coverage": facet_coverage,
                },
            )
        # S05 BUGHUNT B6: surface the actual universe label + size so the UI
        # cannot continue to claim "SP500" coverage when only the mega-cap
        # stub was scanned. `universe_label` flows up untouched.
        warnings: list[str] = list(coverage_warnings)
        if template_mode:
            warnings.append(
                "Template mode: rows are model fixtures, not live market data."
            )
        # The sort runs before the row limit, so a limit keeps the top rows of the
        # requested order rather than the first rows the scan happened to return.
        filtered, sort_applied, sort_warning = _apply_sort(filtered, params.get("sort_by"))
        if sort_warning:
            warnings.append(sort_warning)
        # EQS#1: the pane's row limit caps the returned rows; ``matched`` keeps
        # the full count so the UI can say "N matched, showing M".
        row_limit = _row_limit(params)
        returned = filtered.head(row_limit) if row_limit is not None else filtered
        return FunctionResult(
            code=self.code, instrument=None,
            data=returned.reset_index(drop=True),
            sources=["yfinance"] if live else ["equity_screener_model"],
            warnings=warnings,
            metadata={
                "run_id": run_id,
                "query": query,
                "matched": int(len(filtered)),
                "returned": int(len(returned)),
                "limit": row_limit,
                "scanned": int(len(df)),
                "live": live,
                "template": template_mode,
                "data_mode": "delayed_reference" if live else "modeled",
                "universe": universe_label,
                "universe_size": len(universe),
                "enrichment_coverage": coverage,
                "sort_by": sort_applied,
                **freshness,
                "facets": facets,
                "facet_coverage": facet_coverage,
            },
        )

    async def _live_equity_rows(
        self,
        universe: list[str],
        params: dict[str, Any],
        stamps: dict[str, float] | None = None,
    ) -> list[dict[str, Any]]:
        """Live rows for the requested universe.

        Preferred path: the provider's batched Yahoo fundamentals fills the
        whole universe in a handful of calls, so ``scanned`` reflects the real
        500+ symbol universe instead of the ~11 symbols that used to slip
        inside the per-symbol, rate-limited budget. ``beta``/``industry``/
        ``ps`` are not part of the batch payload, so a bounded rotated REFDATA
        slice refreshes them into a process cache on every live batch scan,
        whatever the query text. Without batch support (or when it hard
        fails) the legacy per-symbol REFDATA fan-out runs unchanged.
        """
        provider = self.deps.yfinance
        batch_fetch = getattr(provider, "fetch_refdata_batch", None)
        batch_rows: dict[str, dict[str, Any]] = {}
        if callable(batch_fetch):
            batch_rows = _batch_cache_read(universe)
            missing = [s for s in universe if str(s).upper() not in batch_rows]
            if missing:
                try:
                    fresh = await batch_fetch(missing) or {}
                except Exception:  # noqa: BLE001 — fall back per symbol below
                    fresh = {}
                fresh = {
                    str(key).upper(): value
                    for key, value in fresh.items()
                    if isinstance(value, dict)
                }
                if fresh:
                    _batch_cache_write(fresh)
                    batch_rows.update(fresh)
        if batch_rows:
            await self._refresh_refdata_slice(universe, params)
            master = _security_master_by_symbol()
            rows: list[dict[str, Any]] = []
            for sym in universe:
                key = str(sym).upper()
                batch = batch_rows.get(key)
                ref = _refdata_cache_read(key)
                if batch is None and ref is None:
                    # The provider has no row for this symbol (delisted or
                    # outside its coverage) — an honest gap, never a stub.
                    continue
                rows.append(_compose_live_row(key, batch, ref, master.get(key)))
                if stamps is not None:
                    times = []
                    if batch is not None and key in _EQS_BATCH_FETCHED_AT:
                        times.append(_EQS_BATCH_FETCHED_AT[key])
                    if ref is not None and key in _EQS_REFDATA_FETCHED_AT:
                        times.append(_EQS_REFDATA_FETCHED_AT[key])
                    # The row is as old as its oldest contributing provider record.
                    if times:
                        stamps[key] = min(times)
            return rows
        return await self._per_symbol_rows(universe, params, stamps)

    async def _per_symbol_rows(
        self,
        universe: list[str],
        params: dict[str, Any],
        stamps: dict[str, float] | None = None,
    ) -> list[dict[str, Any]]:
        """Legacy per-symbol REFDATA fan-out (no batch provider support)."""
        timeout = max(1.0, min(_param_float(params, "refdata_timeout", 2.0), 4.0))
        screen_timeout = max(2.0, min(_param_float(params, "screen_timeout", 4.0), 6.0))
        fetch_started = time.time()

        async def _one(s: str):
            return await self.deps.yfinance.fetch(DataRequest(
                kind=DataKind.REFDATA,
                instrument=Instrument(symbol=s, asset_class=AssetClass.EQUITY, exchange="NASDAQ"),
                extra={"timeout": timeout},
            ))

        tasks = [asyncio.create_task(_one(str(s))) for s in universe]
        done, pending = await asyncio.wait(tasks, timeout=screen_timeout)
        for task in pending:
            task.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
        rows: list[dict[str, Any]] = []
        for sym, task in zip(universe, tasks):
            if task not in done:
                continue
            try:
                result = task.result()
            except Exception:  # noqa: BLE001 — one dead symbol must not kill the scan
                continue
            if result is None:
                continue
            raw = (result.extras or {}).get("raw", {}) if hasattr(result, "extras") else {}
            if stamps is not None:
                # The per-symbol call has no provider timestamp of its own; the fetch start
                # is the honest as-of for a row fetched on this scan.
                stamps[str(sym).upper()] = fetch_started
            rows.append({
                "symbol": sym,
                "exchange": _canonical_exchange(raw.get("fullExchangeName") or raw.get("exchange")),
                "sector": result.sector or raw.get("sector"),
                "industry": result.industry or raw.get("industry"),
                "marketCap": result.market_cap or raw.get("marketCap"),
                "pe": _to_float(raw.get("trailingPE")),
                "pb": _to_float(raw.get("priceToBook")),
                "ps": _to_float(raw.get("priceToSalesTrailing12Months")),
                "dividend_yield": _normalize_dividend_yield(raw.get("dividendYield")),
                "beta": _to_float(raw.get("beta")),
                "country": result.country or raw.get("country"),
            })
        return rows

    async def _refresh_refdata_slice(
        self,
        universe: list[str],
        params: dict[str, Any],
    ) -> None:
        """Cache REFDATA-only fields (beta/industry/ps) in rotated slices.

        The batch endpoint documents marketCap, trailingPE, priceToBook and
        dividendYield (``fetch_refdata_batch``). beta, P/S and industry are read
        from the batch record when Yahoo returns them (``_compose_live_row``); the
        per-symbol REFDATA payload fills what the batch does not carry. Nothing in
        this repo has verified that the v7 quote returns beta, P/S or industry, so
        their coverage is reported, not assumed. Every live batch scan refreshes a
        bounded slice of uncached symbols into a process-local cache. The slice
        used to run only when the query text named one of those fields, which made
        the same universe show different columns depending on the previous query.
        Coverage is reported by ``_enrichment_coverage``; no value is ever invented.

        Throughput: the slice shares Yahoo's token bucket (2 calls/s, burst 5).
        Within the default 3s slice about 5 + 2 * 3 = 11 calls finish; the rest are
        cancelled and stay first in line for the next scan. ``refdata_screen_timeout``
        may be raised to its 5s maximum (about 15 calls) at the cost of scan latency.
        Commit 80d84d7a routed the slice through that bucket instead of bypassing
        it, so REFDATA coverage per scan is lower than the earlier unthrottled slice.
        That is the accepted trade-off against unthrottled public Yahoo requests.
        """
        budget = int(max(0.0, min(_param_float(params, "refdata_budget", 24.0), 64.0)))
        if budget <= 0:
            return
        pending = [
            str(s).upper() for s in universe
            if _refdata_cache_read(str(s).upper()) is None
        ]
        if not pending:
            return
        # EQS#2 follow-up: the slice can only finish about 5 + rate * slice
        # seconds of calls (shared bucket, default 2/s with burst 5, 3s cap),
        # so most of a 24-symbol window is cancelled. The window is therefore
        # picked least-recently-attempted first, and a cancelled symbol keeps
        # its place at the front of the queue. Rotating a fixed index over a
        # shrinking list skipped the cancelled symbols until the index wrapped.
        global _EQS_REFDATA_CURSOR
        count = len(pending)
        cursor = _EQS_REFDATA_CURSOR % count
        tie_rank = {symbol: (index - cursor) % count for index, symbol in enumerate(pending)}
        ordered = sorted(
            pending,
            key=lambda s: (_EQS_REFDATA_ATTEMPTED.get(s, float("-inf")), tie_rank[s]),
        )
        window = ordered[:budget]
        _EQS_REFDATA_CURSOR = (cursor + len(window)) % count
        per_timeout = max(1.0, min(_param_float(params, "refdata_timeout", 2.0), 3.0))
        slice_timeout = max(1.0, min(_param_float(params, "refdata_screen_timeout", 3.0), 5.0))
        semaphore = asyncio.Semaphore(6)

        async def _one(symbol: str):
            async with semaphore:
                return symbol, await self.deps.yfinance.fetch(DataRequest(
                    kind=DataKind.REFDATA,
                    instrument=Instrument(
                        symbol=symbol,
                        asset_class=AssetClass.EQUITY,
                        exchange="NASDAQ",
                    ),
                    # The slice goes through the adapter's shared token bucket like
                    # every other Yahoo call; bypassing it let each scan add up to
                    # `budget` unthrottled public requests. The slice timeout below
                    # caps the wall-clock wait a scan can spend here.
                    extra={"timeout": per_timeout},
                ))

        task_symbol = {asyncio.create_task(_one(symbol)): symbol for symbol in window}
        done, pending_tasks = await asyncio.wait(list(task_symbol), timeout=slice_timeout)
        for task in pending_tasks:
            task.cancel()
        if pending_tasks:
            await asyncio.gather(*pending_tasks, return_exceptions=True)
        now = time.monotonic()
        for task in done:
            # A symbol whose call finished (even if it failed) has been attempted;
            # a cancelled one has not, so it stays first in line for the next scan.
            _EQS_REFDATA_ATTEMPTED[task_symbol[task]] = now
            try:
                symbol, refdata = task.result()
            except Exception:  # noqa: BLE001
                continue
            raw = (refdata.extras or {}).get("raw", {}) if hasattr(refdata, "extras") else {}
            fields = _normalize_raw_fields(raw)
            if any(value is not None for value in fields.values()):
                _refdata_cache_write(symbol, fields)


# ── Live row plumbing (batch cache + REFDATA slice cache) ──
_EQS_BATCH_CACHE_TTL_S = 300.0
_EQS_REFDATA_CACHE_TTL_S = 6 * 3600.0
_EQS_BATCH_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_EQS_REFDATA_CACHE: dict[str, tuple[float, dict[str, Any]]] = {}
_EQS_REFDATA_CURSOR = 0
# Last monotonic time a REFDATA call for the symbol finished (EQS#2 follow-up).
_EQS_REFDATA_ATTEMPTED: dict[str, float] = {}
# Wall-clock (epoch s) of the provider fetch behind each cached record. Monotonic
# expiry stays in the caches above; these feed the as-of and cache-age metadata.
_EQS_BATCH_FETCHED_AT: dict[str, float] = {}
_EQS_REFDATA_FETCHED_AT: dict[str, float] = {}
_SECURITY_MASTER_INDEX: dict[str, dict[str, Any]] | None = None


def _to_float(value: Any) -> float | None:
    try:
        if value in (None, ""):
            return None
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if number == number else None


def _param_float(params: dict[str, Any], name: str, default: float) -> float:
    try:
        return float(params.get(name, default))
    except (TypeError, ValueError):
        return default


def _normalize_raw_fields(raw: dict[str, Any]) -> dict[str, Any]:
    """REFDATA ``raw`` dict → the screener's column vocabulary.

    ``dividend_yield`` is normalised to a decimal fraction (DES helper) so the
    live column and the seeded rows share ONE convention: 1.93 (percent form
    from newer yfinance) becomes 0.0193, and a preset comparing ``> 0.04``
    keeps its documented meaning.
    """
    raw = raw or {}
    return {
        "marketCap": _to_float(raw.get("marketCap")),
        "pe": _to_float(raw.get("trailingPE")),
        "pb": _to_float(raw.get("priceToBook")),
        "ps": _to_float(raw.get("priceToSalesTrailing12Months")),
        "dividend_yield": _normalize_dividend_yield(raw.get("dividendYield")),
        "beta": _to_float(raw.get("beta")),
        "sector": raw.get("sector"),
        "industry": raw.get("industry"),
        "country": raw.get("country"),
        "exchange": _canonical_exchange(raw.get("fullExchangeName") or raw.get("exchange")),
    }


# The SECF security master labels S&P members with GICS-style sector names
# ("Information Technology"), while yfinance — and therefore the EQS template
# rows and pane presets — uses the Yahoo vocabulary ("Technology"). Fold the
# master onto the Yahoo names so `sector = "Technology"` matches the whole
# universe instead of only the REFDATA-sliced rows.
_MASTER_SECTOR_ALIASES = {
    "Information Technology": "Technology",
    "Health Care": "Healthcare",
    "Consumer Discretionary": "Consumer Cyclical",
    "Consumer Staples": "Consumer Defensive",
    "Financials": "Financial Services",
    "Materials": "Basic Materials",
}


def _normalize_sector_name(value: Any) -> Any:
    if not isinstance(value, str):
        return value
    return _MASTER_SECTOR_ALIASES.get(value, value)


def _compose_live_row(
    symbol: str,
    batch: dict[str, Any] | None,
    ref: dict[str, Any] | None,
    master: dict[str, Any] | None,
) -> dict[str, Any]:
    """One live row: batch numbers, REFDATA enrichment, master identity."""
    batch = batch or {}
    ref = ref or {}
    master = master or {}
    market_cap = _to_float(batch.get("marketCap"))
    if market_cap is None:
        market_cap = ref.get("marketCap")
    pe = _to_float(batch.get("trailingPE"))
    if pe is None:
        pe = ref.get("pe")
    pb = _to_float(batch.get("priceToBook"))
    if pb is None:
        pb = ref.get("pb")
    dividend_yield = _normalize_dividend_yield(batch.get("dividendYield"))
    if dividend_yield is None:
        dividend_yield = ref.get("dividend_yield")
    # beta and P/S: REFDATA first, then the batch record when it carries them
    # (EQS#2 follow-up). The batch adapter keeps the raw v7 record, so a field the
    # quote carries is used; an absent field stays None, never an invented value.
    beta = ref.get("beta")
    if beta is None:
        beta = _to_float(batch.get("beta"))
    ps = ref.get("ps")
    if ps is None:
        ps = _to_float(batch.get("priceToSalesTrailing12Months"))
    return {
        "symbol": symbol,
        "sector": (
            ref.get("sector")
            or _normalize_sector_name(master.get("sector"))
            or batch.get("sector")
        ),
        "industry": ref.get("industry") or batch.get("industry"),
        "marketCap": market_cap,
        "pe": pe,
        "pb": pb,
        "ps": ps,
        "dividend_yield": dividend_yield,
        "beta": beta,
        "country": ref.get("country") or master.get("country") or batch.get("country"),
        # Exchange: the quote record's full exchange name (e.g. "NYSE", "NasdaqGS") or its code.
        "exchange": _canonical_exchange(
            ref.get("exchange")
            or batch.get("fullExchangeName")
            or batch.get("exchange")
        ),
    }


_ENRICHMENT_FIELDS = ("beta", "ps", "industry")


def _enrichment_coverage(df: pd.DataFrame) -> dict[str, dict[str, int]]:
    """Per-field count of scanned rows that carry a real value (not a gap)."""
    total = int(len(df))
    out: dict[str, dict[str, int]] = {}
    for field in _ENRICHMENT_FIELDS:
        populated = int(df[field].notna().sum()) if field in df.columns else 0
        out[field] = {"populated": populated, "of": total}
    return out


def _coverage_warnings(coverage: dict[str, dict[str, int]]) -> list[str]:
    warnings: list[str] = []
    for field, counts in coverage.items():
        gaps = counts["of"] - counts["populated"]
        if counts["of"] and gaps > 0:
            warnings.append(
                f"{field} is empty for {gaps} of {counts['of']} scanned rows: no REFDATA "
                "value is cached for them yet, so predicates on it skip those rows. "
                "Coverage grows across runs (rotating REFDATA refresh)."
            )
    return warnings


def _clean_text(value: Any) -> str | None:
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


# Yahoo reports an exchange two ways: the full name on the quote record ("NasdaqGS",
# "NYSEArca") and a short code ("NMS", "NYQ", "PCX"). One value per venue keeps the
# Exchange picker and the ``exchange = "..."`` DSL clause consistent across the batch
# and per-symbol paths. Keys are lower-case letters only (see _canonical_exchange).
_EXCHANGE_CANONICAL: dict[str, str] = {
    "nms": "NASDAQ",
    "ngs": "NASDAQ",
    "ngm": "NASDAQ",
    "ncm": "NASDAQ",
    "nasdaq": "NASDAQ",
    "nasdaqgs": "NASDAQ",
    "nasdaqgm": "NASDAQ",
    "nasdaqcm": "NASDAQ",
    "nasdaqglobalselect": "NASDAQ",
    "nyse": "NYSE",
    "nyq": "NYSE",
    "newyorkstockexchange": "NYSE",
    "ase": "NYSE American",
    "nyseamerican": "NYSE American",
    "amex": "NYSE American",
    "pcx": "NYSE Arca",
    "nysearca": "NYSE Arca",
    "bats": "Cboe BZX",
    "bts": "Cboe BZX",
    "bzx": "Cboe BZX",
    "pnk": "OTC",
    "obb": "OTC",
    "otc": "OTC",
    "otcmarkets": "OTC",
    "lse": "LSE",
    "lon": "LSE",
    "londonstockexchange": "LSE",
    "tyo": "TSE",
    "jpx": "TSE",
    "tokyo": "TSE",
    "tor": "TSX",
    "tsx": "TSX",
    "xtse": "TSX",
    "toronto": "TSX",
    "hkg": "HKEX",
    "hkse": "HKEX",
    "xhkg": "HKEX",
    "hongkong": "HKEX",
    # ISO 10383 market identifier codes (MIC), as some reference records carry them.
    "xnys": "NYSE",
    "xnas": "NASDAQ",
    "xnms": "NASDAQ",
    "xngs": "NASDAQ",
    "xncm": "NASDAQ",
    "xngm": "NASDAQ",
    "arcx": "NYSE Arca",
    "xase": "NYSE American",
    "batq": "Cboe BZX",
    "xlon": "LSE",
    "xtks": "TSE",
    "xetr": "XETRA",
    "xpar": "Euronext Paris",
    "otcm": "OTC",
    "xotc": "OTC",
}


def _canonical_exchange(value: Any) -> str | None:
    """One venue label for a Yahoo exchange name or code; unknown text is kept as given."""
    text = _clean_text(value)
    if text is None:
        return None
    key = re.sub(r"[^a-z]", "", text.lower())
    return _EXCHANGE_CANONICAL.get(key, text)


# Sort keys the EQS sort control sends (seed ``sort_by`` options) mapped to the row
# column and direction. ``matched_score`` keeps the scan order, since no score is
# computed. Any other key, or a key whose column the scan did not return, is reported
# as a warning instead of being applied silently.
EQS_SORT_KEYS: dict[str, tuple[str, bool]] = {
    "market_cap_desc": ("marketCap", False),
    "pe_asc": ("pe", True),
    "div_yield_desc": ("dividend_yield", False),
}
_EQS_SCAN_ORDER_KEYS = frozenset({"matched_score"})


def _apply_sort(df: pd.DataFrame, sort_by: Any) -> tuple[pd.DataFrame, str | None, str | None]:
    """Sort the matched rows by ``sort_by``. Returns (frame, applied key, warning)."""
    key = _clean_text(sort_by)
    if key is None or key in _EQS_SCAN_ORDER_KEYS:
        return df, None, None
    spec = EQS_SORT_KEYS.get(key)
    if spec is None:
        return df, None, f"Sort '{key}' is not supported; rows keep the scan order."
    column, ascending = spec
    if column not in df.columns:
        return df, None, (
            f"Sort '{key}' needs the {column} field, which this scan did not return; "
            "rows keep the scan order."
        )
    if df.empty:
        return df, key, None
    numeric = pd.to_numeric(df[column], errors="coerce")
    if column == "pe":
        # A loss-making company has no meaningful P/E. A negative value must not
        # rank as the "lowest P/E", so non-positive values sort with the missing ones.
        numeric = numeric.where(numeric > 0)
    ordered = (
        df.assign(_eqs_sort=numeric)
        .sort_values("_eqs_sort", ascending=ascending, na_position="last", kind="mergesort")
        .drop(columns="_eqs_sort")
    )
    return ordered, key, None


def _facet_coverage(df: pd.DataFrame) -> dict[str, dict[str, int]]:
    """How many scanned rows reported each facet, so the picker can say what is missing."""
    total = int(len(df))
    out: dict[str, dict[str, int]] = {}
    for column in _FACET_COLUMNS:
        reported = 0
        if column in df.columns:
            reported = sum(1 for value in df[column].tolist() if _clean_text(value))
        out[column] = {"reported": int(reported), "rows": total}
    return out


def _iso_utc(epoch_s: float) -> str:
    return datetime.fromtimestamp(epoch_s, timezone.utc).isoformat()


def _frame_symbols(df: pd.DataFrame) -> list[str]:
    if "symbol" not in df.columns:
        return []
    return [str(v) for v in df["symbol"].tolist()]


def _freshness_metadata(
    stamps: dict[str, float],
    symbols: list[str],
    live: bool,
    now: float | None = None,
) -> dict[str, Any]:
    """Provider as-of and cache age for the scanned rows.

    ``as_of`` is the OLDEST contributing provider fetch (the conservative bound),
    ``as_of_newest`` the newest. ``cache_age_s`` is the age of the oldest. Every
    value is null when there is no live provider record; nothing is invented.
    """
    empty: dict[str, Any] = {
        "as_of": None,
        "as_of_newest": None,
        "cache_age_s": None,
        "as_of_rows": 0,
    }
    if not live or not stamps:
        return empty
    times = [stamps[str(s).upper()] for s in symbols if str(s).upper() in stamps]
    if not times:
        return empty
    clock = time.time() if now is None else now
    oldest, newest = min(times), max(times)
    return {
        "as_of": _iso_utc(oldest),
        "as_of_newest": _iso_utc(newest),
        "cache_age_s": round(max(0.0, clock - oldest), 1),
        "as_of_rows": len(times),
    }


_FACET_COLUMNS = ("country", "exchange", "sector")


def _facets(df: pd.DataFrame) -> dict[str, list[str]]:
    """Distinct non-empty values per facet column across the scanned rows."""
    out: dict[str, list[str]] = {}
    for column in _FACET_COLUMNS:
        values: set[str] = set()
        if column in df.columns:
            for value in df[column].tolist():
                text = _clean_text(value)
                if text:
                    values.add(text)
        out[column] = sorted(values)
    return out


def _batch_cache_read(symbols: list[str]) -> dict[str, dict[str, Any]]:
    now = time.monotonic()
    out: dict[str, dict[str, Any]] = {}
    for symbol in symbols:
        key = str(symbol).upper()
        entry = _EQS_BATCH_CACHE.get(key)
        if entry and entry[0] > now:
            out[key] = entry[1]
    return out


def _batch_cache_write(payload: dict[str, dict[str, Any]]) -> None:
    expires_at = time.monotonic() + _EQS_BATCH_CACHE_TTL_S
    fetched_at = time.time()
    for symbol, raw in payload.items():
        if isinstance(raw, dict) and raw:
            key = str(symbol).upper()
            _EQS_BATCH_CACHE[key] = (expires_at, raw)
            _EQS_BATCH_FETCHED_AT[key] = fetched_at


def _refdata_cache_read(symbol: str) -> dict[str, Any] | None:
    entry = _EQS_REFDATA_CACHE.get(str(symbol).upper())
    if entry and entry[0] > time.monotonic():
        return entry[1]
    return None


def _refdata_cache_write(symbol: str, fields: dict[str, Any]) -> None:
    key = str(symbol).upper()
    _EQS_REFDATA_CACHE[key] = (
        time.monotonic() + _EQS_REFDATA_CACHE_TTL_S,
        fields,
    )
    _EQS_REFDATA_FETCHED_AT[key] = time.time()


def _security_master_by_symbol() -> dict[str, dict[str, Any]]:
    """Bundled SECF master keyed by symbol (sector/country identity)."""
    global _SECURITY_MASTER_INDEX
    if _SECURITY_MASTER_INDEX is None:
        from showme.engine.functions.screen._funcs import _load_security_master

        _SECURITY_MASTER_INDEX = {
            str(row.get("symbol") or "").upper(): row
            for row in _load_security_master()
            if row.get("symbol")
        }
    return _SECURITY_MASTER_INDEX


# S05 BUGHUNT B6: resolve a universe-name string ("SP500", "MEGA15", "TECH10",
# explicit comma list, or already-a-list) into a concrete symbol list AND a
# label that accurately describes what we scanned. The 15-symbol stub keeps
# its existing constituents but is now labeled "MEGA15" instead of riding
# under whatever label the caller provided. SP500 + NDX100 + DOW30 fall back
# to the same MEGA15 stub today because we do not yet bundle the full
# constituent files; the label is degraded so downstream renderers can show
# the truth instead of the request.
_UNIVERSE_PRESETS: dict[str, list[str]] = {
    "MEGA15": [
        "AAPL", "MSFT", "GOOGL", "AMZN", "META", "NVDA", "TSLA", "JPM",
        "V", "WMT", "PG", "UNH", "MA", "HD", "DIS",
    ],
    "TECH10": [
        "AAPL", "MSFT", "GOOGL", "AMZN", "META", "NVDA", "TSLA", "AMD",
        "AVGO", "ORCL",
    ],
}
_UNIVERSE_FALLBACK_LABEL = "MEGA15 (stub for SP500/NDX/DOW until constituents bundle)"


def _resolve_universe(value: Any) -> tuple[list[str], str]:
    if isinstance(value, list):
        cleaned = [str(s).strip().upper() for s in value if str(s).strip()]
        if cleaned:
            return cleaned, f"custom ({len(cleaned)} symbols)"
        return _UNIVERSE_PRESETS["MEGA15"], "MEGA15"
    if isinstance(value, str):
        token = value.strip().upper()
        if token in _UNIVERSE_PRESETS:
            return _UNIVERSE_PRESETS[token], token
        if token in {"SP500", "S&P500", "S&P 500", "NDX100", "NDX", "NASDAQ100", "DJIA", "DOW30"}:
            return _UNIVERSE_PRESETS["MEGA15"], _UNIVERSE_FALLBACK_LABEL
        if "," in token:
            cleaned = [s.strip().upper() for s in token.split(",") if s.strip()]
            if cleaned:
                return cleaned, f"custom ({len(cleaned)} symbols)"
        if token:
            return [token], f"single ({token})"
    return _UNIVERSE_PRESETS["MEGA15"], "MEGA15"


def _row_limit(params: dict[str, Any]) -> int | None:
    """Positive integer row cap from the pane's ``limit``; None means no cap."""
    raw = params.get("limit")
    if raw is None or isinstance(raw, bool) or raw == "":
        return None
    try:
        number = float(raw)
    except (TypeError, ValueError):
        return None
    # inf/-inf/nan cannot be converted to int (OverflowError/ValueError): no cap.
    if number != number or number in (float("inf"), float("-inf")):
        return None
    return int(number) if number >= 1 else None


def _truthy(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if value is None:
        return False
    return str(value).strip().lower() in {"1", "true", "yes", "on"}


def _screen_template_rows(
    instrument: Instrument | None,
    universe: list[str],
) -> list[dict[str, Any]]:
    rows = [
        {"symbol": "AAPL", "sector": "Technology", "industry": "Consumer Electronics",
         "marketCap": 3_000_000_000_000, "pe": 28.4, "pb": 41.0, "ps": 7.2,
         "dividend_yield": 0.005, "beta": 1.2, "country": "US"},
        {"symbol": "MSFT", "sector": "Technology", "industry": "Software",
         "marketCap": 3_200_000_000_000, "pe": 34.0, "pb": 11.8, "ps": 12.1,
         "dividend_yield": 0.008, "beta": 0.9, "country": "US"},
        {"symbol": "BTCUSDT", "sector": "Crypto", "industry": "Digital Assets",
         "marketCap": 1_500_000_000_000, "pe": 0.0, "pb": 0.0, "ps": 0.0,
         "dividend_yield": 0.0, "beta": 1.8, "country": "Global"},
        {"symbol": "EURUSD", "sector": "FX", "industry": "Major Pair",
         "marketCap": 1_000_000_000_000, "pe": 0.0, "pb": 0.0, "ps": 0.0,
         "dividend_yield": 0.0, "beta": 0.4, "country": "Global"},
        {"symbol": "GC=F", "sector": "Commodity", "industry": "Metals",
         "marketCap": 500_000_000_000, "pe": 0.0, "pb": 0.0, "ps": 0.0,
         "dividend_yield": 0.0, "beta": 0.2, "country": "Global"},
    ]
    if instrument and instrument.symbol:
        sym = instrument.symbol.upper()
        if not any(row["symbol"].upper() == sym for row in rows):
            rows.insert(0, {"symbol": sym, "sector": instrument.asset_class.value,
                            "industry": "Selected Instrument", "marketCap": 10_000_000_000,
                            "pe": 0.0, "pb": 0.0, "ps": 0.0,
                            "dividend_yield": 0.0, "beta": 1.0, "country": "Global"})
    for sym in universe[:5]:
        if not any(row["symbol"].upper() == str(sym).upper() for row in rows):
            rows.append({"symbol": str(sym).upper(), "sector": "Template",
                         "industry": "Screen Universe", "marketCap": 5_000_000_000,
                         "pe": 15.0, "pb": 2.0, "ps": 3.0,
                         "dividend_yield": 0.0, "beta": 1.0, "country": "Global"})
    return rows
