"""Eastmoney public endpoints for China A-share and Hong Kong market data.

Keyless JSON endpoints that the open-source akshare library also calls
(push2 quote lists, push2his fund-flow klines, the datacenter report API and
the stock popularity ranking). They are called directly with httpx; no third
party client is installed. Each endpoint is cached on disk with a TTL and
paced per host. Upstream failures raise ``ProviderError`` with a named state,
never a zero-filled row. A field the provider leaves out is ``None``.

Units follow the provider: quote turnover and volume in the listing currency,
HSGT turnover as published in the DEAL_AMT field, margin balances in CNY.
The handler methodology text repeats these.
"""

from __future__ import annotations

import asyncio
import json
import math
import re
import time
from contextvars import ContextVar
from datetime import UTC, datetime
from typing import Any

import httpx

from showme.engine.data_sources.asia.symbols import AsiaSymbol, eastmoney_symbol, normalise_symbol
from showme.engine.data_sources.macro.explorer import common

SOURCE_LABEL = "Eastmoney public endpoints (keyless)"
USER_AGENT = "Mozilla/5.0 (showme-terminal asia markets)"
REFERER = "https://quote.eastmoney.com/"
PUSH2_URL = "https://push2.eastmoney.com/api/qt/clist/get"
PUSH2_ULIST_URL = "https://push2.eastmoney.com/api/qt/ulist.np/get"
PUSH2HIS_FFLOW_URL = "https://push2his.eastmoney.com/api/qt/stock/fflow/daykline/get"
PUSH2HIS_KLINE_URL = "https://push2his.eastmoney.com/api/qt/stock/kline/get"
DATACENTER_URL = "https://datacenter-web.eastmoney.com/api/data/v1/get"
HOT_RANK_URL = "https://emappdata.eastmoney.com/stockrank/getAllCurrentList"
HOT_RANK_GLOBAL_ID = "786e4c21-70dc-435a-93bb-38"
TENCENT_QUOTE_URL = "https://qt.gtimg.cn/q="

MIN_GAP_S = 1.0
TTL_SPOT_S = 60
TTL_FLOW_S = 3600
TTL_BOARD_S = 300
TTL_COMPANY_S = 6 * 3600
TTL_HOT_S = 300
# A board's member total changes slowly, so it is kept for a day in the local cache: each board is
# asked once per day. A page load answers about BOARD_SIZE_BUDGET_S / MIN_GAP_S boards, so a sweep
# fills in over several page loads (one per ~12 boards), then stays complete for the day.
TTL_BOARD_SIZE_S = 24 * 3600
# A board whose total could not be read is not asked again for this long, so a provider that is
# down does not spend every page load's budget on the same failing boards.
TTL_BOARD_SIZE_MISS_S = 600
# Seconds one page load may spend on board member counts (push2 is paced at MIN_GAP_S per call).
BOARD_SIZE_BUDGET_S = 12.0
# Process-wide: board code -> monotonic time before which its failed count is not requested again.
_size_miss_until: dict[str, float] = {}

# Eastmoney market filters (fs). CN covers Shanghai, Shenzhen main, ChiNext, STAR and Beijing.
CN_SPOT_FS = "m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23,m:0+t:81+s:2048"
# B-share listings (Shenzhen t:7, Shanghai t:3). The A-share filter above does not include them.
CN_B_SPOT_FS = "m:0+t:7,m:1+t:3"
HK_SPOT_FS = "m:116+t:3,m:116+t:4"
INDUSTRY_FS = "m:90+t:2"
CONCEPT_FS = "m:90+t:3"

SPOT_FIELDS = "f2,f3,f4,f5,f6,f12,f14,f15,f16,f17,f18"
SORT_FIELDS = {"turnover": "f6", "change": "f3", "volume": "f5"}

# HSGT channel codes as published by the datacenter report. Checked against the
# published totals: 001 + 003 equals 005 and 002 + 004 equals 006.
HSGT_CHANNELS = {
    "001": "north_sh",
    "003": "north_sz",
    "005": "north_total",
    "002": "south_sh",
    "004": "south_sz",
    "006": "south_total",
}

_BOARD_CODE_RE = re.compile(r"^BK\d{4}$")
_TENCENT_LINE_RE = re.compile(r'v_((?:sh|sz|bj|hk)\d{5,6})="([^"]*)"')
_TENCENT_PREFIX = {"SS": "sh", "SZ": "sz", "BJ": "bj"}


def _tencent_id(sym: AsiaSymbol) -> str | None:
    """Tencent quote id (``sz000158``, ``hk00700``); None for an exchange Tencent does not list here."""
    if sym.exchange == "HK":
        return f"hk{sym.code.zfill(5)}"
    prefix = _TENCENT_PREFIX.get(sym.exchange)
    return f"{prefix}{sym.code}" if prefix else None
_DATE_RE = re.compile(r"^(\d{4}-\d{2}-\d{2})")


_FETCH_STAMPS: ContextVar[list[float] | None] = ContextVar("asia_fetch_stamps", default=None)


def begin_fetch_record() -> None:
    """Start collecting the fetch times of the provider answers used by one request."""
    _FETCH_STAMPS.set([])


def record_fetch(epoch_s: float) -> None:
    """Note that an answer used by this request was fetched at ``epoch_s``."""
    stamps = _FETCH_STAMPS.get()
    if stamps is not None:
        stamps.append(float(epoch_s))


def oldest_fetch_iso() -> str | None:
    """UTC ISO time of the oldest answer used by this request, or None when none was recorded."""
    stamps = _FETCH_STAMPS.get()
    if not stamps:
        return None
    return datetime.fromtimestamp(min(stamps), UTC).isoformat()


def _cache_written_at(namespace: str, key: dict[str, Any]) -> float | None:
    """Epoch seconds when a cached payload was stored, or None when the file cannot be read."""
    try:
        stored = json.loads(common._cache_file(namespace, key).read_text(encoding="utf-8"))
        return float(stored["ts"])
    except Exception:  # noqa: BLE001 - an unreadable stamp falls back to the request time
        return None


def _num(value: Any) -> float | None:
    """A provider number, or None for missing, dash or non-finite values."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, str):
        text = value.strip()
        if text in {"", "-", "--"}:
            return None
        try:
            value = float(text)
        except ValueError:
            return None
    if not isinstance(value, (int, float)):
        return None
    number = float(value)
    return number if math.isfinite(number) else None


def _date_text(value: Any) -> str | None:
    match = _DATE_RE.match(str(value or "").strip())
    return match.group(1) if match else None


def _push2_diff(payload: Any) -> list[dict[str, Any]]:
    """The ``diff`` list of a push2 response; a missing list is a provider failure."""
    if not isinstance(payload, dict):
        raise common.ProviderError("provider_unavailable", "push2 returned an unexpected body", "Try again later.")
    data = payload.get("data")
    if not isinstance(data, dict):
        raise common.ProviderError("provider_unavailable", "push2 returned no data", "Try again later.")
    diff = data.get("diff")
    if isinstance(diff, dict):
        diff = list(diff.values())
    if not isinstance(diff, list):
        raise common.ProviderError("provider_unavailable", "push2 returned no diff list", "Try again later.")
    return [item for item in diff if isinstance(item, dict)]


class EastmoneyAsiaAdapter:
    """Reads the Eastmoney endpoints above and returns normalised rows."""

    def __init__(self, *, use_cache: bool = True) -> None:
        self._use_cache = use_cache

    # ------------------------------------------------------------ transport

    async def _call(self, method: str, url: str, *, params: dict[str, Any] | None = None, json_body: Any = None) -> Any:
        host = httpx.URL(url).host
        await common._pace(host, MIN_GAP_S)
        try:
            async with httpx.AsyncClient(
                timeout=common.TIMEOUT_S,
                headers={"User-Agent": USER_AGENT, "Referer": REFERER},
                transport=common._TRANSPORT,
                follow_redirects=True,
            ) as client:
                response = await client.request(method, url, params=params, json=json_body)
        except httpx.HTTPError as exc:
            raise common.ProviderError(
                "provider_unavailable",
                f"{host} is unreachable ({type(exc).__name__})",
                "Try again in a few minutes.",
            ) from exc
        failure = common._state_for_status(host, response.status_code)
        if failure is not None:
            raise failure
        try:
            return response.json()
        except ValueError as exc:
            raise common.ProviderError(
                "provider_unavailable",
                f"{host} returned a body that is not JSON",
                "The endpoint changed or is blocked. Try again later.",
            ) from exc

    async def _cached(self, namespace: str, key: dict[str, Any], ttl_s: float, fetch: Any) -> list[dict[str, Any]]:
        if not self._use_cache:
            rows = await fetch()
            record_fetch(time.time())
            return rows
        rows, hit = await common.cached(
            f"asia-{namespace}",
            key,
            ttl_s,
            fetch,
            usable=lambda value: isinstance(value, list) and len(value) > 0,
        )
        # A cached answer is as old as the fetch that stored it, not as old as this request.
        written = _cache_written_at(f"asia-{namespace}", key) if hit else None
        record_fetch(written if written is not None else time.time())
        return rows

    async def _call_text(self, url: str) -> str:
        """GET a text endpoint. The body is decoded as GBK, the charset the Tencent quote endpoint uses."""
        host = httpx.URL(url).host
        await common._pace(host, MIN_GAP_S)
        try:
            async with httpx.AsyncClient(
                timeout=common.TIMEOUT_S,
                headers={"User-Agent": USER_AGENT, "Referer": REFERER},
                transport=common._TRANSPORT,
                follow_redirects=True,
            ) as client:
                response = await client.get(url)
        except httpx.HTTPError as exc:
            raise common.ProviderError(
                "provider_unavailable",
                f"{host} is unreachable ({type(exc).__name__})",
                "Try again in a few minutes.",
            ) from exc
        failure = common._state_for_status(host, response.status_code)
        if failure is not None:
            raise failure
        return response.content.decode("gbk", errors="replace")

    async def _names_tencent(self, syms: list[AsiaSymbol]) -> dict[str, str]:
        """Names keyed by Yahoo-style symbol from one Tencent quote call; empty when it fails.

        Tencent answers ``v_sz000158="51~<name>~<code>~..."`` per listing. A missing or
        placeholder name is left out, never invented from the code.
        """
        by_id: dict[str, str] = {}
        for sym in syms:
            tid = _tencent_id(sym)
            if tid:
                by_id[tid] = sym.symbol
        if not by_id:
            return {}
        try:
            text = await self._call_text(f"{TENCENT_QUOTE_URL}{','.join(by_id)}")
        except common.ProviderError:
            return {}
        names: dict[str, str] = {}
        for match in _TENCENT_LINE_RE.finditer(text):
            symbol = by_id.get(match.group(1))
            fields = match.group(2).split("~")
            name = fields[1].strip() if len(fields) > 1 else ""
            if symbol and name and name not in {"-", "--"} and not name.startswith("pv_none"):
                names[symbol] = name
        return names

    @staticmethod
    def _datacenter_rows(payload: Any, report: str) -> list[dict[str, Any]]:
        if not isinstance(payload, dict):
            raise common.ProviderError("provider_unavailable", f"{report} returned an unexpected body", "Try again later.")
        if payload.get("success") is False or payload.get("result") is None:
            message = str(payload.get("message") or "no result")
            state = "not_found" if "不存在" in message else "provider_unavailable"
            raise common.ProviderError(state, f"{report} refused: {message}", "The endpoint changed or is blocked.")
        result = payload.get("result") or {}
        data = result.get("data") if isinstance(result, dict) else None
        if not isinstance(data, list):
            raise common.ProviderError("provider_unavailable", f"{report} returned no data list", "Try again later.")
        return [row for row in data if isinstance(row, dict)]

    # ------------------------------------------------------------ quotes

    async def spot_board(self, market: str, *, sort: str = "turnover", limit: int = 50) -> list[dict[str, Any]]:
        """Top ``limit`` listings by ``sort`` in CN A-shares, CN B-shares (``CN B``) or HK."""
        market_key = "HK" if market == "HK" else "CN"
        sort_field = SORT_FIELDS.get(sort, "f6")
        if market_key == "HK":
            fs = HK_SPOT_FS
        elif market == "CN B":
            fs = CN_B_SPOT_FS
        else:
            fs = CN_SPOT_FS
        key = {"market": "CN B" if fs == CN_B_SPOT_FS else market_key, "sort": sort_field, "limit": int(limit)}

        async def fetch() -> list[dict[str, Any]]:
            payload = await self._call(
                "GET",
                PUSH2_URL,
                params={
                    "pn": 1, "pz": int(limit), "po": 1, "np": 1, "fltt": 2, "invt": 2,
                    "fid": sort_field, "fs": fs, "fields": SPOT_FIELDS,
                },
            )
            rows: list[dict[str, Any]] = []
            for item in _push2_diff(payload):
                code = str(item.get("f12") or "").strip()
                sym = eastmoney_symbol(code, market_key)
                if sym is None:
                    continue
                rows.append(
                    {
                        "symbol": sym.symbol,
                        "code": sym.code,
                        "exchange": sym.exchange,
                        "name": str(item.get("f14") or "") or None,
                        "last": _num(item.get("f2")),
                        "change": _num(item.get("f4")),
                        "change_pct": _num(item.get("f3")),
                        "open": _num(item.get("f17")),
                        "high": _num(item.get("f15")),
                        "low": _num(item.get("f16")),
                        "prev_close": _num(item.get("f18")),
                        "volume": _num(item.get("f5")),
                        "turnover": _num(item.get("f6")),
                    }
                )
            return rows

        return await self._cached("spot", key, TTL_SPOT_S, fetch)

    async def _names_by_secid(self, secids: list[str]) -> dict[str, str]:
        """Names for Eastmoney secids (``1.600519``, ``116.00700``) from one batched quote call.

        A failed or partial lookup returns what it has; the caller keeps a name as None
        when it is missing. Names are never invented from the code.
        """
        if not secids:
            return {}
        try:
            payload = await self._call(
                "GET",
                PUSH2_ULIST_URL,
                params={"fltt": 2, "invt": 2, "fields": "f12,f13,f14", "secids": ",".join(secids)},
            )
            diff = _push2_diff(payload)
        except common.ProviderError:
            return {}
        names: dict[str, str] = {}
        for item in diff:
            market = _num(item.get("f13"))
            code = str(item.get("f12") or "").strip()
            name = str(item.get("f14") or "").strip()
            if market is None or not code or not name or name in {"-", "--"}:
                continue
            names[f"{int(market)}.{code}"] = name
        return names

    async def hot_rank(self, *, limit: int = 50) -> list[dict[str, Any]]:
        """Stock popularity ranking (CN). Names come from one batched quote lookup; None when it fails."""
        key = {"limit": int(limit)}

        async def fetch() -> list[dict[str, Any]]:
            payload = await self._call(
                "POST",
                HOT_RANK_URL,
                json_body={
                    "appId": "appId01",
                    "globalId": HOT_RANK_GLOBAL_ID,
                    "marketType": "",
                    "pageNo": 1,
                    "pageSize": int(limit),
                },
            )
            if not isinstance(payload, dict) or payload.get("status") not in (0, None):
                raise common.ProviderError("provider_unavailable", "hot ranking refused", "Try again later.")
            items = payload.get("data")
            if not isinstance(items, list):
                raise common.ProviderError("provider_unavailable", "hot ranking returned no list", "Try again later.")
            rows: list[dict[str, Any]] = []
            resolved: list[AsiaSymbol] = []
            for item in items:
                if not isinstance(item, dict):
                    continue
                sym = normalise_symbol(str(item.get("sc") or ""))
                if sym is None:
                    continue
                resolved.append(sym)
                rank = _num(item.get("rk"))
                rows.append({
                    "rank": int(rank) if rank is not None else None,
                    "symbol": sym.symbol,
                    "code": sym.code,
                    "exchange": sym.exchange,
                    "name": None,
                })
            names = await self._names_by_secid([sym.secid for sym in resolved])
            for row, sym in zip(rows, resolved, strict=True):
                row["name"] = names.get(sym.secid)
                row["name_source"] = "eastmoney" if row["name"] else None
            # push2 can be unreachable while the ranking itself works. Names still missing
            # come from the Tencent quote endpoint, and each row says which source named it.
            unnamed = [sym for row, sym in zip(rows, resolved, strict=True) if row["name"] is None]
            if unnamed:
                fallback = await self._names_tencent(unnamed)
                for row, sym in zip(rows, resolved, strict=True):
                    if row["name"] is None and fallback.get(sym.symbol):
                        row["name"] = fallback[sym.symbol]
                        row["name_source"] = "tencent"
            return rows

        return await self._cached("hot", key, TTL_HOT_S, fetch)

    # ------------------------------------------------------------ flows

    async def hsgt_daily(self, *, days: int = 20) -> list[dict[str, Any]]:
        """Stock Connect turnover and net flow per trading day, newest first."""
        pages = max(1, int(days)) * len(HSGT_CHANNELS)
        key = {"days": int(days)}

        async def fetch() -> list[dict[str, Any]]:
            payload = await self._call(
                "GET",
                DATACENTER_URL,
                params={
                    "reportName": "RPT_MUTUAL_DEAL_HISTORY",
                    "columns": "ALL",
                    "pageNumber": 1,
                    "pageSize": pages,
                    "sortColumns": "TRADE_DATE",
                    "sortTypes": -1,
                },
            )
            by_date: dict[str, dict[str, Any]] = {}
            for item in self._datacenter_rows(payload, "RPT_MUTUAL_DEAL_HISTORY"):
                date_text = _date_text(item.get("TRADE_DATE"))
                channel = HSGT_CHANNELS.get(str(item.get("MUTUAL_TYPE") or ""))
                if date_text is None or channel is None:
                    continue
                row = by_date.setdefault(date_text, {"date": date_text})
                row[f"{channel}_turnover"] = _num(item.get("DEAL_AMT"))
                row[f"{channel}_net"] = _num(item.get("NET_DEAL_AMT"))
            rows = [by_date[d] for d in sorted(by_date, reverse=True)]
            return rows[: int(days)]

        return await self._cached("hsgt", key, TTL_FLOW_S, fetch)

    async def margin_daily(self, *, days: int = 20) -> list[dict[str, Any]]:
        """Market-wide margin financing and securities lending balances (CNY), newest first."""
        key = {"days": int(days)}

        async def fetch() -> list[dict[str, Any]]:
            payload = await self._call(
                "GET",
                DATACENTER_URL,
                params={
                    "reportName": "RPTA_RZRQ_LSHJ",
                    "columns": "ALL",
                    "pageNumber": 1,
                    "pageSize": int(days),
                    "sortColumns": "DIM_DATE",
                    "sortTypes": -1,
                },
            )
            rows: list[dict[str, Any]] = []
            for item in self._datacenter_rows(payload, "RPTA_RZRQ_LSHJ"):
                date_text = _date_text(item.get("DIM_DATE"))
                if date_text is None:
                    continue
                rows.append({
                    "date": date_text,
                    "financing_balance": _num(item.get("RZYE")),
                    "financing_buy": _num(item.get("RZMRE")),
                    "financing_repay": _num(item.get("RZCHE")),
                    "financing_net": _num(item.get("RZJME")),
                    "lending_balance": _num(item.get("RQYE")),
                    "total_balance": _num(item.get("RZRQYE")),
                })
            return rows

        return await self._cached("margin", key, TTL_FLOW_S, fetch)

    async def fund_flow(self, sym: AsiaSymbol, *, days: int = 20) -> list[dict[str, Any]]:
        """Single-stock daily main, large and small order net inflows (CNY), newest first."""
        if not sym.is_cn:
            raise common.ProviderError("input_error", "fund flow is served for CN A-shares only", "Enter a 6-digit A-share code.")
        key = {"symbol": sym.symbol, "days": int(days)}

        async def fetch() -> list[dict[str, Any]]:
            payload = await self._call(
                "GET",
                PUSH2HIS_FFLOW_URL,
                params={
                    "lmt": int(days), "klt": 101, "secid": sym.secid,
                    "fields1": "f1,f2,f3,f7",
                    "fields2": "f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61,f62,f63,f64,f65",
                },
            )
            data = payload.get("data") if isinstance(payload, dict) else None
            if not isinstance(data, dict) or not isinstance(data.get("klines"), list):
                raise common.ProviderError("provider_unavailable", "fund flow returned no klines", "Try again later.")
            rows: list[dict[str, Any]] = []
            for line in data["klines"]:
                parts = str(line).split(",")
                date_text = _date_text(parts[0] if parts else "")
                if date_text is None:
                    continue

                def part(index: int, _parts: list[str] = parts) -> float | None:
                    return _num(_parts[index]) if index < len(_parts) else None

                rows.append({
                    "date": date_text,
                    "main_net": part(1),
                    "small_net": part(2),
                    "medium_net": part(3),
                    "large_net": part(4),
                    "super_large_net": part(5),
                    "main_pct": part(6),
                    "close": part(11),
                    "change_pct": part(12),
                })
            rows.reverse()
            return rows[: int(days)]

        return await self._cached("fflow", key, TTL_FLOW_S, fetch)

    async def kline_daily(self, sym: AsiaSymbol, *, days: int = 120) -> list[dict[str, Any]]:
        """Daily forward-adjusted candles for one A-share or HK stock, newest first.

        Volume is the provider's traded volume (A-shares in lots of 100 shares);
        amplitude, change and turnover rate are the provider's own fields.
        """
        key = {"secid": sym.secid, "days": int(days)}

        async def fetch() -> list[dict[str, Any]]:
            payload = await self._call(
                "GET",
                PUSH2HIS_KLINE_URL,
                params={
                    "secid": sym.secid, "klt": 101, "fqt": 1, "lmt": int(days), "end": "20500101",
                    "fields1": "f1,f2,f3,f4,f5,f6",
                    "fields2": "f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61",
                },
            )
            data = payload.get("data") if isinstance(payload, dict) else None
            if not isinstance(data, dict) or not isinstance(data.get("klines"), list):
                raise common.ProviderError("provider_unavailable", "kline returned no candles", "Try again later.")
            rows: list[dict[str, Any]] = []
            for line in data["klines"]:
                parts = str(line).split(",")
                date_text = _date_text(parts[0] if parts else "")
                if date_text is None:
                    continue

                def part(index: int, _parts: list[str] = parts) -> float | None:
                    return _num(_parts[index]) if index < len(_parts) else None

                rows.append({
                    "date": date_text,
                    "symbol": sym.symbol,
                    "open": part(1),
                    "close": part(2),
                    "high": part(3),
                    "low": part(4),
                    "volume": part(5),
                    "turnover": part(6),
                    "amplitude_pct": part(7),
                    "change_pct": part(8),
                    "change": part(9),
                    "turnover_rate": part(10),
                })
            rows.sort(key=lambda r: r["date"], reverse=True)
            return rows[: int(days)]

        return await self._cached("kline", key, TTL_FLOW_S, fetch)

    # ------------------------------------------------------------ boards

    async def board_ranking(self, kind: str = "industry", *, limit: int = 50) -> list[dict[str, Any]]:
        """Industry or concept boards ranked by change, with the leading stock."""
        fs = CONCEPT_FS if kind == "concept" else INDUSTRY_FS
        key = {"kind": kind, "limit": int(limit)}

        async def fetch() -> list[dict[str, Any]]:
            payload = await self._call(
                "GET",
                PUSH2_URL,
                params={
                    "pn": 1, "pz": int(limit), "po": 1, "np": 1, "fltt": 2, "invt": 2,
                    "fid": "f3", "fs": fs,
                    "fields": "f2,f3,f4,f8,f12,f14,f104,f105,f128,f136,f140",
                },
            )
            rows: list[dict[str, Any]] = []
            for item in _push2_diff(payload):
                code = str(item.get("f12") or "").strip()
                if not _BOARD_CODE_RE.match(code):
                    continue
                rows.append({
                    "board_code": code,
                    "name": str(item.get("f14") or "") or None,
                    "index": _num(item.get("f2")),
                    "change_pct": _num(item.get("f3")),
                    "change": _num(item.get("f4")),
                    "turnover_rate": _num(item.get("f8")),
                    "up_count": _num(item.get("f104")),
                    "down_count": _num(item.get("f105")),
                    "leader_name": str(item.get("f128") or "") or None,
                    "leader_code": str(item.get("f140") or "") or None,
                    "leader_change_pct": _num(item.get("f136")),
                })
            return rows

        return await self._cached("boards", key, TTL_BOARD_S, fetch)

    async def board_size(self, board_code: str) -> int | None:
        """Number of stocks in one board, from the provider's total for its member list.

        One listing row is requested; the total field counts every member. None when
        the provider returns no total, so the caller leaves the size as a gap.
        """
        code = str(board_code or "").strip().upper()
        if not _BOARD_CODE_RE.match(code):
            return None
        key = {"board": code}
        now = time.monotonic()
        if _size_miss_until.get(code, 0.0) > now:
            return None

        async def fetch() -> list[dict[str, Any]]:
            payload = await self._call(
                "GET",
                PUSH2_URL,
                params={
                    "pn": 1, "pz": 1, "po": 1, "np": 1, "fltt": 2, "invt": 2,
                    "fid": "f3", "fs": f"b:{code}", "fields": "f12",
                },
            )
            data = payload.get("data") if isinstance(payload, dict) else None
            total = _num(data.get("total")) if isinstance(data, dict) else None
            if total is None or total < 0:
                raise common.ProviderError("provider_unavailable", f"board {code} returned no member total", "Try again later.")
            return [{"board": code, "count": int(total)}]

        try:
            rows = await self._cached("board-size", key, TTL_BOARD_SIZE_S, fetch)
        except common.ProviderError:
            _size_miss_until[code] = now + TTL_BOARD_SIZE_MISS_S
            return None
        return int(rows[0]["count"]) if rows else None

    async def board_sizes(self, codes: list[str], *, budget_s: float = BOARD_SIZE_BUDGET_S) -> dict[str, int | None]:
        """Member counts for several boards within ``budget_s`` seconds.

        The push2 host is paced (one call per ``MIN_GAP_S``), so a full sweep of 100
        boards cannot finish inside a page load. Boards answered within the budget keep
        their count; the rest stay None (a gap, never estimated). Answers that arrived
        are cached by ``board_size``, so later requests reuse them.
        """
        sizes: dict[str, int | None] = {code: None for code in codes}
        semaphore = asyncio.Semaphore(4)

        async def one(code: str) -> None:
            async with semaphore:
                sizes[code] = await self.board_size(code)

        tasks = [asyncio.ensure_future(one(code)) for code in dict.fromkeys(codes)]
        if tasks:
            done, pending = await asyncio.wait(tasks, timeout=budget_s)
            for task in pending:
                task.cancel()
            if pending:
                await asyncio.gather(*pending, return_exceptions=True)
            for task in done:
                if not task.cancelled() and task.exception() is not None:
                    raise task.exception()  # type: ignore[misc]
        return sizes

    async def board_members(self, board_code: str, *, limit: int = 50) -> list[dict[str, Any]]:
        """Constituent stocks of one board (BKxxxx), by change."""
        code = str(board_code or "").strip().upper()
        if not _BOARD_CODE_RE.match(code):
            raise common.ProviderError("input_error", f"{board_code!r} is not a board code", "Use a code such as BK1277.")
        key = {"board": code, "limit": int(limit)}

        async def fetch() -> list[dict[str, Any]]:
            payload = await self._call(
                "GET",
                PUSH2_URL,
                params={
                    "pn": 1, "pz": int(limit), "po": 1, "np": 1, "fltt": 2, "invt": 2,
                    "fid": "f3", "fs": f"b:{code}", "fields": "f2,f3,f5,f6,f12,f14",
                },
            )
            rows: list[dict[str, Any]] = []
            for item in _push2_diff(payload):
                sym = normalise_symbol(str(item.get("f12") or "").strip())
                if sym is None:
                    continue
                rows.append({
                    "symbol": sym.symbol,
                    "code": sym.code,
                    "name": str(item.get("f14") or "") or None,
                    "last": _num(item.get("f2")),
                    "change_pct": _num(item.get("f3")),
                    "volume": _num(item.get("f5")),
                    "turnover": _num(item.get("f6")),
                })
            return rows

        return await self._cached("board-members", key, TTL_BOARD_S, fetch)

    # ------------------------------------------------------------ company

    async def holders(self, sym: AsiaSymbol, *, limit: int = 10) -> list[dict[str, Any]]:
        """Top free-float holders in the latest disclosed report."""
        if not sym.is_cn or sym.secucode is None:
            raise common.ProviderError("input_error", "holder lists are served for CN A-shares only", "Enter a 6-digit A-share code.")
        key = {"secucode": sym.secucode, "limit": int(limit)}

        async def fetch() -> list[dict[str, Any]]:
            payload = await self._call(
                "GET",
                DATACENTER_URL,
                params={
                    "reportName": "RPT_F10_EH_FREEHOLDERS",
                    "columns": "ALL",
                    "filter": f'(SECUCODE="{sym.secucode}")',
                    "pageNumber": 1,
                    "pageSize": 60,
                    "sortColumns": "END_DATE",
                    "sortTypes": -1,
                },
            )
            raw = self._datacenter_rows(payload, "RPT_F10_EH_FREEHOLDERS")
            dates = [d for d in (_date_text(r.get("END_DATE")) for r in raw) if d]
            if not dates:
                return []
            latest = max(dates)
            rows: list[dict[str, Any]] = []
            for item in raw:
                if _date_text(item.get("END_DATE")) != latest:
                    continue
                rank = _num(item.get("HOLDER_RANK"))
                rows.append({
                    "rank": int(rank) if rank is not None else None,
                    "holder": str(item.get("HOLDER_NAME") or "") or None,
                    "holder_type": str(item.get("HOLDER_TYPE") or "") or None,
                    "shares": _num(item.get("HOLD_NUM")),
                    "free_float_pct": _num(item.get("FREE_HOLDNUM_RATIO")),
                    "share_change": str(item.get("HOLD_NUM_CHANGE") or "") or None,
                    "end_date": latest,
                })
            rows.sort(key=lambda r: (r["rank"] is None, r["rank"] or 0))
            return rows[: int(limit)]

        return await self._cached("holders", key, TTL_COMPANY_S, fetch)

    async def financials(self, sym: AsiaSymbol, *, periods: int = 8) -> list[dict[str, Any]]:
        """Reported financial summary per period (CNY; percentages as the provider gives them)."""
        if not sym.is_cn:
            raise common.ProviderError("input_error", "financial summaries are served for CN A-shares only", "Enter a 6-digit A-share code.")
        key = {"code": sym.code, "periods": int(periods)}

        async def fetch() -> list[dict[str, Any]]:
            payload = await self._call(
                "GET",
                DATACENTER_URL,
                params={
                    "reportName": "RPT_LICO_FN_CPD",
                    "columns": "ALL",
                    "filter": f'(SECURITY_CODE="{sym.code}")',
                    "pageNumber": 1,
                    "pageSize": int(periods),
                    "sortColumns": "REPORTDATE",
                    "sortTypes": -1,
                },
            )
            rows: list[dict[str, Any]] = []
            for item in self._datacenter_rows(payload, "RPT_LICO_FN_CPD"):
                report_date = _date_text(item.get("REPORTDATE"))
                if report_date is None:
                    continue
                rows.append({
                    "report_date": report_date,
                    "revenue": _num(item.get("TOTAL_OPERATE_INCOME")),
                    "net_profit": _num(item.get("PARENT_NETPROFIT")),
                    "eps": _num(item.get("BASIC_EPS")),
                    "bps": _num(item.get("BPS")),
                    "roe_pct": _num(item.get("WEIGHTAVG_ROE")),
                    "gross_margin_pct": _num(item.get("XSMLL")),
                    "revenue_yoy_pct": _num(item.get("YSTZ")),
                    "profit_yoy_pct": _num(item.get("SJLTZ")),
                })
            return rows

        return await self._cached("financials", key, TTL_COMPANY_S, fetch)


__all__ = ["EastmoneyAsiaAdapter", "HSGT_CHANNELS", "SOURCE_LABEL"]
