"""ASIA — Asia Markets: China A-share and Hong Kong data without a login.

One handler, several views (the pane groups them as tabs):

* ``board``     top listings in CN A-share or HK by turnover, change or volume
* ``flows``     Stock Connect (HSGT) turnover and net flow, market margin balances,
                or a single A-share's daily main fund flow
* ``boards``    industry or concept board ranking; ``board`` drills into members
* ``company``   top free-float holders and reported financial summary (A-shares)
* ``hot``       stock popularity ranking
* ``baskets``   regional equity baskets (India, China ADRs, Japan, Korea,
                Hong Kong, US megacaps) quoted through the keyless quote service
* ``explorer``  the endpoint catalogue; ``endpoint`` executes one entry

CN and HK data comes from public Eastmoney endpoints through
``EastmoneyAsiaAdapter``; no akshare or other new dependency is used. Nothing is
estimated or zero-filled: a field the provider does not return is ``None``, an
endpoint that refuses or changes is a named ``provider_unavailable`` state, and
every answer carries its source and the time it was fetched.
"""

from __future__ import annotations

import asyncio
import statistics
from datetime import UTC, datetime
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.data_sources.asia.eastmoney import SOURCE_LABEL as EASTMONEY_SOURCE
from showme.engine.data_sources.asia.eastmoney import (
    EastmoneyAsiaAdapter,
    begin_fetch_record,
    oldest_fetch_iso,
)
from showme.engine.data_sources.asia.symbols import REGIONS, AsiaSymbol, normalise_symbol, region_of
from showme.engine.data_sources.macro.explorer.common import ProviderError
from showme.quotes import fetch_quote_snapshot

VIEWS = ("board", "flows", "boards", "company", "hot", "baskets", "explorer")
MARKETS = ("CN", "HK")
# Explorer region filter: "ALL" keeps every row; the others keep rows whose exchange suffix places them there.
EXPLORER_REGIONS = ("ALL", *REGIONS)
SORTS = ("turnover", "change", "volume")
FLOWS = ("hsgt", "margin", "fund_flow")
BOARD_KINDS = ("industry", "concept")
TENCENT_NAME_SOURCE = "Tencent quote feed (keyless) for names the Eastmoney lookup did not return"
BASKET_SOURCE = "Quote service (keyless: Yahoo chart and fallbacks via showme.quotes)"
BASKET_CATALOG_SOURCE = "Curated basket catalogue in showme (static list, no quotes)"
BASKET_COUNTRY = {
    "india": "IN", "china_adr": "CN", "japan": "JP", "korea": "KR", "hong_kong": "HK", "us_megacaps": "US",
    "djia": "US", "ndx": "US",
}
QUOTE_TEMPLATE_SOURCE = "showme_quote_template"
QUOTE_CONCURRENCY = 4

# Curated regional constituents. Real, large, listed names. The lists are
# deliberately short and say so; a basket is never presented as a full index.
BASKETS: dict[str, tuple[str, list[tuple[str, str]]]] = {
    "india": (
        "India NSE large caps",
        [
            ("RELIANCE.NS", "Reliance Industries"),
            ("TCS.NS", "Tata Consultancy Services"),
            ("HDFCBANK.NS", "HDFC Bank"),
            ("ICICIBANK.NS", "ICICI Bank"),
            ("INFY.NS", "Infosys"),
            ("BHARTIARTL.NS", "Bharti Airtel"),
            ("SBIN.NS", "State Bank of India"),
            ("ITC.NS", "ITC"),
            ("HINDUNILVR.NS", "Hindustan Unilever"),
            ("KOTAKBANK.NS", "Kotak Mahindra Bank"),
        ],
    ),
    "china_adr": (
        "China ADRs (US listings)",
        [
            ("BABA", "Alibaba"),
            ("PDD", "PDD Holdings"),
            ("JD", "JD.com"),
            ("BIDU", "Baidu"),
            ("NIO", "NIO"),
            ("LI", "Li Auto"),
            ("XPEV", "XPeng"),
            ("TCOM", "Trip.com Group"),
            ("NTES", "NetEase"),
            ("BILI", "Bilibili"),
        ],
    ),
    "japan": (
        "Japan TSE large caps",
        [
            ("7203.T", "Toyota Motor"),
            ("6758.T", "Sony Group"),
            ("9984.T", "SoftBank Group"),
            ("8306.T", "Mitsubishi UFJ Financial"),
            ("6861.T", "Keyence"),
            ("9432.T", "NTT"),
            ("8035.T", "Tokyo Electron"),
            ("7974.T", "Nintendo"),
            ("6098.T", "Recruit Holdings"),
            ("4063.T", "Shin-Etsu Chemical"),
        ],
    ),
    "korea": (
        "Korea KRX large caps",
        [
            ("005930.KS", "Samsung Electronics"),
            ("000660.KS", "SK hynix"),
            ("373220.KS", "LG Energy Solution"),
            ("207940.KS", "Samsung Biologics"),
            ("005380.KS", "Hyundai Motor"),
            ("035420.KS", "NAVER"),
            ("035720.KS", "Kakao"),
            ("051910.KS", "LG Chem"),
            ("068270.KS", "Celltrion"),
            ("005490.KS", "POSCO Holdings"),
        ],
    ),
    "hong_kong": (
        "Hong Kong HKEX large caps",
        [
            ("0700.HK", "Tencent"),
            ("9988.HK", "Alibaba Group"),
            ("3690.HK", "Meituan"),
            ("1810.HK", "Xiaomi"),
            ("0941.HK", "China Mobile"),
            ("1299.HK", "AIA Group"),
            ("0005.HK", "HSBC Holdings"),
            ("2318.HK", "Ping An Insurance"),
            ("0939.HK", "China Construction Bank"),
            ("1398.HK", "ICBC"),
        ],
    ),
    "us_megacaps": (
        "US megacaps",
        [
            ("AAPL", "Apple"),
            ("MSFT", "Microsoft"),
            ("NVDA", "NVIDIA"),
            ("AMZN", "Amazon"),
            ("GOOGL", "Alphabet"),
            ("META", "Meta Platforms"),
            ("AVGO", "Broadcom"),
            ("TSLA", "Tesla"),
            ("BRK-B", "Berkshire Hathaway B"),
            ("LLY", "Eli Lilly"),
        ],
    ),
}

# Index-based baskets. Their members are the bundled index tables of ICX (index_roster), so a
# basket and ICX agree on who sits in the index. Dow 30 is the full roster; Nasdaq-100 is a
# curated subset of its 100 names. The official count travels with each basket so a subset is
# labelled as one (summary.partial, a warning), never presented as the whole index.
INDEX_BASKET_CODES: dict[str, tuple[str, str]] = {
    "djia": ("DJIA", "Dow Jones Industrial Average"),
    "ndx": ("NDX", "Nasdaq-100"),
}


def _build_index_baskets() -> dict[str, tuple[str, list[tuple[str, str]], int | None]]:
    from showme.engine.functions.screen.icx import index_roster

    built: dict[str, tuple[str, list[tuple[str, str]], int | None]] = {}
    for key, (code, name) in INDEX_BASKET_CODES.items():
        members, official = index_roster(code)
        if not members:
            continue
        count = f"{len(members)} of {official}" if official and len(members) < official else f"{len(members)}"
        built[key] = (f"{name} ({count} names)", members, official)
    return built


INDEX_BASKETS: dict[str, tuple[str, list[tuple[str, str]], int | None]] = _build_index_baskets()


def _basket_label(key: str) -> str:
    if key in BASKETS:
        return BASKETS[key][0]
    if key in INDEX_BASKETS:
        return INDEX_BASKETS[key][0]
    return key


def _basket_members(key: str) -> list[tuple[str, str]]:
    return BASKETS[key][1] if key in BASKETS else INDEX_BASKETS[key][1]


def _basket_official(key: str) -> int | None:
    return INDEX_BASKETS[key][2] if key in INDEX_BASKETS else None

# Explorer catalogue: every entry maps to one adapter call. ``params`` lists the
# inputs the entry reads, so the explorer shows only controls that take effect.
CATALOG: list[dict[str, Any]] = [
    {"id": "cn_spot", "category": "Realtime", "title": "China A-share ranking",
     "description": "Top listings by turnover, change or volume, CNY.", "params": ["sort", "limit"]},
    {"id": "hk_spot", "category": "Realtime", "title": "Hong Kong ranking",
     "description": "Top listings by turnover, change or volume, HKD.", "params": ["sort", "limit"]},
    {"id": "kline_daily", "category": "Historical", "title": "Daily candles",
     "description": "Daily open, high, low, close, volume and turnover for one A-share or HK stock, forward-adjusted.",
     "params": ["symbol", "days"]},
    {"id": "hsgt_daily", "category": "Margin and HSGT", "title": "Stock Connect daily",
     "description": "Northbound and southbound turnover per day; net is null where not published.", "params": ["days"]},
    {"id": "margin_daily", "category": "Margin and HSGT", "title": "Market margin balances",
     "description": "Financing and securities lending balances per day, CNY.", "params": ["days"]},
    {"id": "stock_fund_flow", "category": "Fund flow", "title": "Single-stock order flow",
     "description": "Daily main, large and small order net inflow for one A-share, CNY.", "params": ["symbol", "days"]},
    {"id": "industry_boards", "category": "Boards", "title": "Industry boards",
     "description": "Industry board ranking by change, with the leading stock.", "params": ["limit"]},
    {"id": "concept_boards", "category": "Boards", "title": "Concept boards",
     "description": "Concept board ranking by change, with the leading stock.", "params": ["limit"]},
    {"id": "board_members", "category": "Boards", "title": "Board constituents",
     "description": "Stocks in one board (BK code), by change.", "params": ["board", "limit"]},
    {"id": "top_holders", "category": "Holders", "title": "Top free-float holders",
     "description": "Largest free-float holders in the latest disclosed report.", "params": ["symbol", "limit"]},
    {"id": "financial_summary", "category": "Financials", "title": "Financial summary",
     "description": "Revenue, profit, EPS, ROE and growth by reporting period.", "params": ["symbol", "limit"]},
    {"id": "hot_rank", "category": "Hot news", "title": "Popularity ranking",
     "description": "Stock popularity ranking from the public feed, with names from a batched quote lookup (a dash where the lookup fails).", "params": ["limit"]},
]

METHODOLOGY = (
    "China A-share and Hong Kong data comes from public Eastmoney endpoints without a key, read directly "
    "over HTTPS and cached briefly (quotes 60 s, boards 5 min, flows 1 h, company data 6 h). Bare codes "
    "resolve by exchange digit range: 6xxxxx, 5xxxxx and 900xxx (B-share) to .SS, 0/1/2/3xxxxx (2xxxxx is a "
    "B-share) to .SZ, 4/8/92xxxx to .BJ, and 1-5 digit codes to Hong Kong .HK. Ambiguous codes are refused rather than guessed. "
    "The explorer region filter reads the same suffixes: CN A, CN B (B-shares), HK or US (plain letters). Turnover and volume "
    "are in the listing currency. HSGT turnover is the provider's DEAL_AMT field; a net figure is shown only "
    "where the provider publishes it. Margin balances are CNY. Missing values are null, never zero. "
    "Regional baskets are short, curated lists of large names, not full indices. Index baskets take their members "
    "from the bundled ICX index tables: Dow 30 is the full roster, Nasdaq-100 is a curated subset of its 100 names "
    "and is labelled partial. Their median and breadth use only names that returned a quote."
)

FIELD_DICTIONARY = {
    "symbol": "Yahoo-style ticker with exchange suffix (600519.SS, 0700.HK).",
    "change_pct": "Percentage change on the day (provider value).",
    "turnover": "Traded value over the day in the listing currency (null when not returned).",
    "net": "Net flow (inflow minus outflow); null when the provider does not publish it.",
    "financing_balance": "Outstanding margin financing balance, CNY.",
    "region": "Listing region from the exchange suffix: CN A, CN B (B-shares), HK, US, or ALL for no filter.",
    "volume": "Traded volume as the provider publishes it (A-share candles in lots of 100 shares).",
}

_ERROR_STATES = {"input_error": "input_error"}


def _int(params: dict[str, Any], key: str, default: int, low: int, high: int) -> int:
    try:
        value = int(float(params.get(key, default)))
    except (TypeError, ValueError):
        value = default
    return max(low, min(high, value))


def _choice(params: dict[str, Any], key: str, allowed: tuple[str, ...], default: str) -> str:
    """The allowed option matching the input ignoring case (``hk`` is ``HK``), else the default."""
    raw = str(params.get(key) or default).strip().lower()
    for option in allowed:
        if option.lower() == raw:
            return option
    return default


def _now_iso() -> str:
    return datetime.now(UTC).isoformat()


def _filter_region(rows: list[dict[str, Any]], region: str) -> tuple[list[dict[str, Any]], str | None]:
    """Keep the rows whose ``symbol`` suffix places them in ``region``.

    An endpoint whose rows carry no symbol (holders, financial periods, Stock
    Connect days) cannot be filtered; the rows are returned unchanged with a note.
    """
    if not rows:
        return rows, None
    if not any("symbol" in row for row in rows):
        return rows, f"This endpoint has no per-stock symbols, so the {region} region filter is not applied."
    kept = [row for row in rows if region_of(row.get("symbol")) == region]
    if not kept:
        return kept, f"No listing in this result sits in {region}."
    return kept, None


def _flag(params: dict[str, Any], key: str) -> bool:
    """A true/false input: booleans, or the text 1, true, yes and on."""
    value = params.get(key)
    if isinstance(value, bool):
        return value
    return str(value or "").strip().lower() in {"1", "true", "yes", "on"}


def _median(values: list[float]) -> float | None:
    return float(statistics.median(values)) if values else None


def _basket_rows(
    members: list[tuple[str, str]], snapshots: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for (symbol, label), snap in zip(members, snapshots, strict=True):
        rows.append({
            "symbol": symbol,
            "name": label,
            "last": snap.get("last"),
            "change_pct": snap.get("change_pct"),
            "volume": snap.get("volume"),
            "currency": snap.get("currency"),
            "source": snap.get("source"),
            "fetched_at": snap.get("fetched_at"),
            "error": snap.get("error"),
        })
    return rows


def _basket_summary(key: str, rows: list[dict[str, Any]]) -> dict[str, Any]:
    changes = [r["change_pct"] for r in rows if r["change_pct"] is not None]
    official = _basket_official(key)
    return {
        "basket": key,
        "label": _basket_label(key),
        "listed": len(rows),
        "official_count": official,
        "partial": official is not None and len(rows) < official,
        "priced": sum(1 for r in rows if r["last"] is not None),
        "advancers": sum(1 for c in changes if c > 0),
        "decliners": sum(1 for c in changes if c < 0),
        "unchanged": sum(1 for c in changes if c == 0),
        "median_change_pct": _median(changes),
    }


async def _one_quote(symbol: str, semaphore: asyncio.Semaphore) -> dict[str, Any]:
    try:
        async with semaphore:
            snapshot = await fetch_quote_snapshot(symbol)
    except Exception as exc:  # noqa: BLE001 - a missing quote is a gap, reported with its reason
        return {"last": None, "change_pct": None, "volume": None, "currency": None,
                "source": None, "fetched_at": None, "error": str(exc) or type(exc).__name__}
    if not isinstance(snapshot, dict) or snapshot.get("source") == QUOTE_TEMPLATE_SOURCE:
        return {"last": None, "change_pct": None, "volume": None, "currency": None,
                "source": None, "fetched_at": None, "error": "no live quote"}

    def _float(value: Any) -> float | None:
        try:
            number = float(value)
        except (TypeError, ValueError):
            return None
        return number if number == number and abs(number) != float("inf") else None

    last = _float(snapshot.get("last"))
    return {
        "last": last,
        "change_pct": _float(snapshot.get("change_pct")) if last is not None else None,
        "volume": _float(snapshot.get("volume")),
        "currency": snapshot.get("currency"),
        "source": snapshot.get("source"),
        "fetched_at": snapshot.get("fetched_at"),
        "error": None if last is not None else "no last price returned",
    }


def _hot_source(rows: list[dict[str, Any]]) -> str:
    """Eastmoney label, plus the Tencent feed when any row's name came from it."""
    if any(row.get("name_source") == "tencent" for row in rows):
        return f"{EASTMONEY_SOURCE}; {TENCENT_NAME_SOURCE}"
    return EASTMONEY_SOURCE


@FunctionRegistry.register
class ASIAFunction(BaseFunction):
    code = "ASIA"
    name = "Asia Markets"
    category = "screen"
    asset_classes = ("equity", "etf")
    description = "China A-share and Hong Kong boards, flows, holders and regional baskets from keyless public endpoints."

    def __init__(self, deps: Any = None) -> None:
        super().__init__(deps)
        self._adapter: EastmoneyAsiaAdapter | None = None

    def _provider(self) -> EastmoneyAsiaAdapter:
        if self._adapter is None:
            self._adapter = EastmoneyAsiaAdapter()
        return self._adapter

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        begin_fetch_record()
        view = _choice(params, "view", VIEWS, "board")
        handlers = {
            "board": self._view_board,
            "flows": self._view_flows,
            "boards": self._view_boards,
            "company": self._view_company,
            "hot": self._view_hot,
            "baskets": self._view_baskets,
            "explorer": self._view_explorer,
        }
        return await handlers[view](instrument, params)

    # ------------------------------------------------------------ envelope

    def _envelope(
        self,
        instrument: Instrument | None,
        view: str,
        *,
        status: str,
        rows: list[dict[str, Any]],
        source: str,
        summary: dict[str, Any] | None = None,
        warnings: list[str] | None = None,
        next_actions: list[str] | None = None,
        extra: dict[str, Any] | None = None,
    ) -> FunctionResult:
        data: dict[str, Any] = {
            "status": status,
            "view": view,
            # The oldest provider answer this request used (a cached answer keeps its fetch time).
            "as_of": oldest_fetch_iso() or _now_iso(),
            "source": source,
            "rows": rows,
            "summary": summary or {},
            "warnings": list(warnings or []),
            "methodology": METHODOLOGY,
            "field_dictionary": FIELD_DICTIONARY,
            "next_actions": next_actions or [],
        }
        if extra:
            data.update(extra)
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data=data,
            metadata={"view": view, "live": status in {"ok", "empty"}},
            sources=[source],
            warnings=list(warnings or []),
        )

    def _provider_failure(
        self, instrument: Instrument | None, view: str, source: str, exc: ProviderError, extra: dict[str, Any] | None = None
    ) -> FunctionResult:
        status = "input_error" if exc.state in _ERROR_STATES else "provider_unavailable"
        return self._envelope(
            instrument,
            view,
            status=status,
            rows=[],
            source=source,
            warnings=[exc.message],
            next_actions=[exc.next_action] if exc.next_action else [],
            summary={"state": exc.state, "message": exc.message},
            extra=extra,
        )

    # ------------------------------------------------------------ views

    async def _view_board(self, instrument: Instrument | None, params: dict[str, Any]) -> FunctionResult:
        market = _choice(params, "market", MARKETS, "CN")
        sort = _choice(params, "sort", SORTS, "turnover")
        limit = _int(params, "limit", 50, 5, 100)
        try:
            rows = await self._provider().spot_board(market, sort=sort, limit=limit)
        except ProviderError as exc:
            return self._provider_failure(instrument, "board", EASTMONEY_SOURCE, exc)
        return self._envelope(
            instrument,
            "board",
            status="ok" if rows else "empty",
            rows=rows,
            source=EASTMONEY_SOURCE,
            summary={"market": market, "sort": sort, "count": len(rows), "scope": f"top {limit} by {sort}"},
            warnings=[] if rows else ["The provider returned no listings for this market right now."],
            next_actions=["Switch market or sort order", "Open a listing in DES"],
        )

    async def _view_flows(self, instrument: Instrument | None, params: dict[str, Any]) -> FunctionResult:
        flow = _choice(params, "flow", FLOWS, "hsgt")
        days = _int(params, "days", 20, 5, 120)
        provider = self._provider()
        extra: dict[str, Any] = {"flow": flow}
        try:
            if flow == "hsgt":
                rows = await provider.hsgt_daily(days=days)
                net_published = any(r.get("north_total_net") is not None for r in rows)
                extra["net_published"] = net_published
                warnings = [] if net_published or not rows else [
                    "The provider returned turnover but no northbound net figure for these days; net is shown as a gap."
                ]
                summary = {"flow": "hsgt", "days": days, "count": len(rows), "net_published": net_published}
            elif flow == "margin":
                rows = await provider.margin_daily(days=days)
                warnings = []
                summary = {"flow": "margin", "days": days, "count": len(rows)}
            else:
                sym: AsiaSymbol | None = normalise_symbol(params.get("symbol"))
                if sym is None or not sym.is_cn:
                    return self._envelope(
                        instrument, "flows", status="input_error", rows=[], source=EASTMONEY_SOURCE,
                        warnings=["Enter an A-share code such as 600519 or 000001 for fund flow."],
                        summary={"flow": "fund_flow", "days": days, "count": 0},
                        extra=extra,
                    )
                rows = await provider.fund_flow(sym, days=days)
                warnings = []
                summary = {"flow": "fund_flow", "symbol": sym.symbol, "days": days, "count": len(rows)}
                extra["symbol"] = sym.symbol
        except ProviderError as exc:
            return self._provider_failure(instrument, "flows", EASTMONEY_SOURCE, exc, extra=extra)
        if not rows:
            warnings = ["The provider returned no rows for this period."]
        return self._envelope(
            instrument,
            "flows",
            status="ok" if rows else "empty",
            rows=rows,
            source=EASTMONEY_SOURCE,
            summary=summary,
            warnings=warnings,
            extra=extra,
            next_actions=["Change the window in days", "Open a stock's fund flow in the explorer"],
        )

    async def _view_boards(self, instrument: Instrument | None, params: dict[str, Any]) -> FunctionResult:
        kind = _choice(params, "board_kind", BOARD_KINDS, "industry")
        limit = _int(params, "limit", 50, 5, 100)
        board = str(params.get("board") or "").strip().upper()
        provider = self._provider()
        try:
            if board:
                rows = await provider.board_members(board, limit=limit)
                return self._envelope(
                    instrument,
                    "boards",
                    status="ok" if rows else "empty",
                    rows=rows,
                    source=EASTMONEY_SOURCE,
                    summary={"board": board, "count": len(rows)},
                    extra={"board": board, "board_kind": kind},
                    next_actions=["Back to the board ranking"],
                )
            rows = await provider.board_ranking(kind, limit=limit)
        except ProviderError as exc:
            return self._provider_failure(instrument, "boards", EASTMONEY_SOURCE, exc, extra={"board_kind": kind})
        warnings: list[str] = []
        sized_summary: dict[str, Any] = {}
        if rows and _flag(params, "with_totals"):
            # Member counts cost one request per board, so they are asked for only when a caller sizes by them.
            sizes = await provider.board_sizes([str(row.get("board_code") or "") for row in rows])
            for row in rows:
                row["constituents"] = sizes.get(str(row.get("board_code") or ""))
            missing = sum(1 for row in rows if row["constituents"] is None)
            sized_summary = {"sized": len(rows) - missing, "unsized": missing}
            if missing:
                warnings.append(
                    f"{missing} of {len(rows)} boards have no member count yet (the provider is paced or returned none "
                    "within the time budget); they are left out of the size map and fill in on a later refresh."
                )
        return self._envelope(
            instrument,
            "boards",
            status="ok" if rows else "empty",
            rows=rows,
            source=EASTMONEY_SOURCE,
            summary={"board_kind": kind, "count": len(rows), "order": "change_pct desc", **sized_summary},
            warnings=warnings,
            extra={"board_kind": kind},
            next_actions=["Open a board to see its constituents"],
        )

    async def _view_company(self, instrument: Instrument | None, params: dict[str, Any]) -> FunctionResult:
        sym = normalise_symbol(params.get("symbol"))
        if sym is None or not sym.is_cn:
            return self._envelope(
                instrument, "company", status="input_error", rows=[], source=EASTMONEY_SOURCE,
                warnings=["Enter an A-share code such as 600519 or 000001."],
                summary={"symbol": str(params.get("symbol") or "")},
            )
        periods = _int(params, "limit", 8, 1, 12)
        provider = self._provider()
        blocks: dict[str, dict[str, Any]] = {}
        # Factories, not coroutines: a coroutine built up front and never awaited would leak.
        for name, call in (
            ("holders", lambda: provider.holders(sym, limit=10)),
            ("financials", lambda: provider.financials(sym, periods=periods)),
        ):
            try:
                rows = await call()
                blocks[name] = {"status": "ok" if rows else "empty", "rows": rows, "message": None}
            except ProviderError as exc:
                blocks[name] = {"status": "input_error" if exc.state in _ERROR_STATES else "provider_unavailable",
                                "rows": [], "message": exc.message}
        any_ok = any(block["status"] == "ok" for block in blocks.values())
        any_unavailable = any(block["status"] == "provider_unavailable" for block in blocks.values())
        status = "ok" if any_ok else ("provider_unavailable" if any_unavailable else "empty")
        warnings = [block["message"] for block in blocks.values() if block["message"]]
        return self._envelope(
            instrument,
            "company",
            status=status,
            rows=blocks["financials"]["rows"],
            source=EASTMONEY_SOURCE,
            summary={"symbol": sym.symbol, "holders": len(blocks["holders"]["rows"]),
                     "financial_periods": len(blocks["financials"]["rows"])},
            warnings=warnings,
            extra={"symbol": sym.symbol, "blocks": blocks},
            next_actions=["Open the company in FA or HDS"],
        )

    async def _view_hot(self, instrument: Instrument | None, params: dict[str, Any]) -> FunctionResult:
        limit = _int(params, "limit", 50, 5, 100)
        try:
            rows = await self._provider().hot_rank(limit=limit)
        except ProviderError as exc:
            return self._provider_failure(instrument, "hot", EASTMONEY_SOURCE, exc)
        return self._envelope(
            instrument,
            "hot",
            status="ok" if rows else "empty",
            rows=rows,
            source=_hot_source(rows),
            summary={
                "count": len(rows),
                "order": "rank asc",
                "names_from_tencent": sum(1 for row in rows if row.get("name_source") == "tencent"),
            },
            next_actions=["Open a ranked stock in DES"],
        )

    async def _view_baskets(self, instrument: Instrument | None, params: dict[str, Any]) -> FunctionResult:
        # ``all`` quotes every basket in one answer (MAP baskets view); ``catalog``
        # lists member symbols without any quote call (WATCH preset menu seeds).
        all_keys = (*BASKETS, *INDEX_BASKETS)
        key = _choice(params, "basket", (*all_keys, "all", "catalog"), "india")
        basket_options = {k: _basket_label(k) for k in all_keys}
        if key == "catalog":
            rows = [
                {"basket": bkey, "basket_label": _basket_label(bkey), "country": BASKET_COUNTRY.get(bkey, ""),
                 "symbol": symbol, "name": name, "last": None, "change_pct": None, "volume": None,
                 "currency": None, "source": None, "fetched_at": None, "error": None}
                for bkey in all_keys for symbol, name in _basket_members(bkey)
            ]
            return self._envelope(
                instrument, "baskets", status="ok", rows=rows, source=BASKET_CATALOG_SOURCE,
                summary={"basket": "catalog", "label": "Regional baskets", "listed": len(rows)},
                warnings=[], extra={"basket": "catalog", "basket_options": basket_options},
                next_actions=["Seed a WATCH list from a basket"],
            )
        keys = list(all_keys) if key == "all" else [key]
        members_all = [(bkey, symbol, name) for bkey in keys for symbol, name in _basket_members(bkey)]
        semaphore = asyncio.Semaphore(QUOTE_CONCURRENCY)
        snapshots = await asyncio.gather(*(_one_quote(symbol, semaphore) for _b, symbol, _n in members_all))
        rows: list[dict[str, Any]] = []
        for (bkey, symbol, name), snap in zip(members_all, snapshots, strict=True):
            row = _basket_rows([(symbol, name)], [snap])[0]
            row.update({"basket": bkey, "basket_label": _basket_label(bkey), "country": BASKET_COUNTRY.get(bkey, "")})
            rows.append(row)
        summaries = [_basket_summary(bkey, [r for r in rows if r["basket"] == bkey]) for bkey in keys]
        if key == "all":
            summary = {**_basket_summary("all", rows), "label": "All regional baskets", "baskets": summaries}
        else:
            summary = summaries[0]
        missing = len(rows) - summary["priced"]
        warnings = [f"{missing} of {len(rows)} names returned no quote; they are shown as gaps."] if missing else []
        # An index basket built from a subset table is named as one, never as the whole index.
        warnings += [
            f"{item['label']}: {item['listed']} of {item['official_count']} index members are bundled, "
            "so this basket is a curated subset of the index, not the index itself."
            for item in summaries if item["partial"]
        ]
        return self._envelope(
            instrument,
            "baskets",
            status="ok" if summary["priced"] else "provider_unavailable",
            rows=rows,
            source=BASKET_SOURCE,
            summary=summary,
            warnings=warnings if summary["priced"] else [*warnings, "No quote is available for this basket right now."],
            extra={"basket": key, "basket_options": basket_options},
            next_actions=["Open a name in DES", "Switch basket"],
        )

    async def _view_explorer(self, instrument: Instrument | None, params: dict[str, Any]) -> FunctionResult:
        endpoint = str(params.get("endpoint") or "").strip()
        if not endpoint:
            return self._envelope(
                instrument, "explorer", status="ok", rows=[dict(entry) for entry in CATALOG],
                source=EASTMONEY_SOURCE, summary={"count": len(CATALOG)},
                extra={"catalog_only": True},
                next_actions=["Pick an endpoint and execute it"],
            )
        entry = next((item for item in CATALOG if item["id"] == endpoint), None)
        if entry is None:
            return self._envelope(
                instrument, "explorer", status="input_error", rows=[], source=EASTMONEY_SOURCE,
                warnings=[f"Unknown endpoint {endpoint!r}; choose one from the catalogue."],
                summary={"endpoint": endpoint},
            )
        provider = self._provider()
        used: dict[str, Any] = {}
        region = _choice(params, "region", EXPLORER_REGIONS, "ALL")
        try:
            if endpoint in {"cn_spot", "hk_spot"}:
                used = {"sort": _choice(params, "sort", SORTS, "turnover"), "limit": _int(params, "limit", 50, 5, 100)}
                # The A-share ranking carries no B-shares; the CN B region reads the B-share listings instead.
                market = "HK" if endpoint == "hk_spot" else ("CN B" if region == "CN B" else "CN")
                rows = await provider.spot_board(market, sort=used["sort"], limit=used["limit"])
            elif endpoint == "hsgt_daily":
                used = {"days": _int(params, "days", 20, 5, 120)}
                rows = await provider.hsgt_daily(days=used["days"])
            elif endpoint == "margin_daily":
                used = {"days": _int(params, "days", 20, 5, 120)}
                rows = await provider.margin_daily(days=used["days"])
            elif endpoint == "stock_fund_flow":
                sym = normalise_symbol(params.get("symbol"))
                used = {"symbol": sym.symbol if sym else str(params.get("symbol") or ""),
                        "days": _int(params, "days", 20, 5, 120)}
                if sym is None:
                    raise ProviderError("input_error", "fund flow needs an A-share symbol", "Enter 600519 or 000001.")
                rows = await provider.fund_flow(sym, days=used["days"])
            elif endpoint in {"industry_boards", "concept_boards"}:
                used = {"limit": _int(params, "limit", 50, 5, 100)}
                kind = "concept" if endpoint == "concept_boards" else "industry"
                rows = await provider.board_ranking(kind, limit=used["limit"])
            elif endpoint == "board_members":
                board = str(params.get("board") or "").strip().upper()
                used = {"board": board, "limit": _int(params, "limit", 50, 5, 100)}
                rows = await provider.board_members(board, limit=used["limit"])
            elif endpoint == "top_holders":
                sym = normalise_symbol(params.get("symbol"))
                used = {"symbol": sym.symbol if sym else str(params.get("symbol") or "")}
                if sym is None:
                    raise ProviderError("input_error", "holders need an A-share symbol", "Enter 600519 or 000001.")
                rows = await provider.holders(sym, limit=_int(params, "limit", 10, 1, 60))
                used["limit"] = _int(params, "limit", 10, 1, 60)
            elif endpoint == "financial_summary":
                sym = normalise_symbol(params.get("symbol"))
                used = {"symbol": sym.symbol if sym else str(params.get("symbol") or ""),
                        "limit": _int(params, "limit", 8, 1, 12)}
                if sym is None:
                    raise ProviderError("input_error", "financials need an A-share symbol", "Enter 600519 or 000001.")
                rows = await provider.financials(sym, periods=used["limit"])
            elif endpoint == "kline_daily":
                sym = normalise_symbol(params.get("symbol"))
                used = {"symbol": sym.symbol if sym else str(params.get("symbol") or ""),
                        "days": _int(params, "days", 120, 5, 500)}
                if sym is None:
                    raise ProviderError("input_error", "candles need an A-share or Hong Kong symbol", "Enter 600519, 000001 or 0700.")
                rows = await provider.kline_daily(sym, days=used["days"])
            else:
                used = {"limit": _int(params, "limit", 50, 5, 100)}
                rows = await provider.hot_rank(limit=used["limit"])
        except ProviderError as exc:
            return self._provider_failure(instrument, "explorer", EASTMONEY_SOURCE, exc,
                                          extra={"endpoint": endpoint, "endpoint_params": used})
        used["region"] = region
        region_note: str | None = None
        if region != "ALL":
            rows, region_note = _filter_region(rows, region)
        warnings = [region_note] if region_note else []
        return self._envelope(
            instrument,
            "explorer",
            status="ok" if rows else "empty",
            rows=rows,
            source=_hot_source(rows),
            summary={"endpoint": endpoint, "count": len(rows), "region": region},
            warnings=warnings,
            extra={"endpoint": endpoint, "endpoint_title": entry["title"], "endpoint_params": used},
            next_actions=["Run another endpoint"],
        )


__all__ = ["ASIAFunction", "BASKETS", "CATALOG", "VIEWS"]
