"""Curated public China and Hong Kong market endpoints (Eastmoney and Sina), keyless.

This is a minimal, generic endpoint browser: a fixed catalogue of 21 public
endpoints, each with typed parameters, a request builder and a parser. Nothing
here is a template or demo value; a failed or changed answer is reported as a
state with its reason, never as zero rows.

Providers
* Eastmoney push2 / push2his (K-line, quotes, rankings, Stock Connect flow) and
  the Eastmoney datacenter reports (GDP, CPI, PMI, money supply, city house prices).
* Sina hq.sinajs.cn quote lines (GBK text, needs a finance.sina.com.cn Referer) and
  the Sina CN_MarketData K-line JSON.

The catalogue was checked against the live endpoints when it was written; the
recorded answers used in the tests live under tests/fixtures/macro_w3/cn.
Eastmoney and Sina may change or throttle these endpoints without notice, which
the browser reports as a provider state.
"""

from __future__ import annotations

import csv
import io
import json
import re
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from typing import Any

import httpx

from showme.engine.data_sources.macro import govdata_adapter as gd

USER_AGENT = "showme-terminal/1.0"
# Under the server's 14 s function limit, so a slow endpoint fails with its own reason.
TIMEOUT_S = 10.0

EM_KLINE = "https://push2his.eastmoney.com/api/qt/stock/kline/get"
EM_QUOTE = "https://push2.eastmoney.com/api/qt/stock/get"
EM_CLIST = "https://push2.eastmoney.com/api/qt/clist/get"
EM_KAMT = "https://push2.eastmoney.com/api/qt/kamt/get"
EM_DATACENTER = "https://datacenter-web.eastmoney.com/api/data/v1/get"
SINA_QUOTE = "https://hq.sinajs.cn/list"
SINA_KLINE = "https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData"
SINA_REFERER = "https://finance.sina.com.cn"

KLINE_FIELDS1 = "f1,f2,f3"
KLINE_FIELDS2 = "f51,f52,f53,f54,f55,f56,f57"
KLINE_COLUMNS = ("date", "open", "close", "high", "low", "volume", "amount")
QUOTE_FIELDS = "f43,f44,f45,f46,f47,f48,f57,f58,f59,f60,f170"
CN_A_SHARES_FS = "m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23"

_SYMBOL = re.compile(r"^[A-Za-z0-9_.,\-]{1,80}$")
_SECID = re.compile(r"^\d{1,3}\.[A-Za-z0-9._\-]{1,20}$")
_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


@dataclass(frozen=True)
class ParamSpec:
    """One user-facing parameter. ``query`` is the provider parameter it maps to."""

    name: str
    label: str
    kind: str  # "text" | "date" | "int"
    query: str
    default: Any = None
    help: str = ""
    minimum: int | None = None
    maximum: int | None = None
    required: bool = False


@dataclass(frozen=True)
class Column:
    key: str
    label: str


@dataclass(frozen=True)
class Endpoint:
    id: str
    provider: str
    title: str
    description: str
    url: str
    parser: str
    params: tuple[ParamSpec, ...] = ()
    static: dict[str, Any] = field(default_factory=dict)
    columns: tuple[Column, ...] = ()
    encoding: str = "utf-8"
    referer: str | None = None
    ttl_s: int = 300


_SECID_SPEC = ParamSpec(
    "secid", "Market code", "text", "secid", default="1.000001",
    help="Eastmoney secid: 1.000001 Shanghai index, 0.399001 Shenzhen index, 116.00700 HK stock, 105.AAPL US stock.",
    required=True,
)
_KLINE_RANGE = (
    ParamSpec("start", "Start", "date", "beg", default="one_year_ago", help="YYYY-MM-DD"),
    ParamSpec("end", "End", "date", "end", default="today", help="YYYY-MM-DD"),
)
_COUNT_100 = ParamSpec("count", "Rows", "int", "pageSize", default=20, minimum=1, maximum=100)
_SINA_SYMBOL = ParamSpec(
    "symbol", "Symbol", "text", "list", default="sh000001",
    help="Sina symbol, for example sh000001, sz399001, gb_aapl, hf_CL, fx_susdcny, rt_hkHSI.",
    required=True,
)

_SINA_CN_LABELS = (
    Column("name", "Name"), Column("open", "Open"), Column("prev_close", "Prev close"),
    Column("price", "Last"), Column("high", "High"), Column("low", "Low"),
    Column("volume", "Volume"), Column("amount", "Amount"),
)


def _kline_endpoint(eid: str, title: str, klt: int, description: str) -> Endpoint:
    return Endpoint(
        id=eid,
        provider="Eastmoney",
        title=title,
        description=description,
        url=EM_KLINE,
        parser="em_kline",
        params=(_SECID_SPEC, *_KLINE_RANGE),
        static={"fields1": KLINE_FIELDS1, "fields2": KLINE_FIELDS2, "klt": klt, "fqt": 1},
        columns=tuple(Column(k, k.replace("_", " ").capitalize()) for k in KLINE_COLUMNS),
        ttl_s=900,
    )


def _rpt_endpoint(eid: str, title: str, report: str, columns: tuple[tuple[str, str], ...], description: str,
                  count: int = 12) -> Endpoint:
    return Endpoint(
        id=eid,
        provider="Eastmoney",
        title=title,
        description=description,
        url=EM_DATACENTER,
        parser="em_report",
        params=(ParamSpec("count", "Rows", "int", "pageSize", default=count, minimum=1, maximum=100),),
        static={
            "reportName": report,
            "columns": "ALL",
            "pageNumber": 1,
            "sortColumns": "REPORT_DATE",
            "sortTypes": -1,
        },
        columns=tuple(Column(k, label) for k, label in columns),
        ttl_s=6 * 3600,
    )


ENDPOINTS: tuple[Endpoint, ...] = (
    _kline_endpoint("em_kline_daily", "Daily K-line", 101,
                    "Daily open, close, high, low, volume and amount for one market code (Eastmoney, forward-adjusted)."),
    _kline_endpoint("em_kline_weekly", "Weekly K-line", 102,
                    "Weekly bars for one market code, forward-adjusted."),
    _kline_endpoint("em_kline_monthly", "Monthly K-line", 103,
                    "Monthly bars for one market code, forward-adjusted."),
    Endpoint(
        id="em_quote_stock",
        provider="Eastmoney",
        title="Quote snapshot",
        description="Latest price, day range, volume and change for one market code. Prices are scaled by the published decimals.",
        url=EM_QUOTE,
        parser="em_quote",
        params=(_SECID_SPEC,),
        static={"fields": QUOTE_FIELDS},
        columns=(Column("code", "Code"), Column("name", "Name"), Column("price", "Last"),
                 Column("open", "Open"), Column("high", "High"), Column("low", "Low"),
                 Column("prev_close", "Prev close"), Column("change_pct", "Change %"),
                 Column("volume", "Volume"), Column("amount", "Amount")),
        ttl_s=30,
    ),
    Endpoint(
        id="em_clist_cn_gainers",
        provider="Eastmoney",
        title="A-share ranking by change",
        description="Shanghai and Shenzhen A-share stocks ranked by day change, highest first.",
        url=EM_CLIST,
        parser="em_clist",
        params=(_COUNT_100,),
        static={"pn": 1, "po": 1, "np": 1, "fltt": 2, "invt": 2, "fid": "f3",
                "fs": CN_A_SHARES_FS, "fields": "f2,f3,f12,f14"},
        columns=(Column("code", "Code"), Column("name", "Name"), Column("price", "Last"),
                 Column("change_pct", "Change %")),
        ttl_s=60,
    ),
    Endpoint(
        id="em_clist_hk_stocks",
        provider="Eastmoney",
        title="Hong Kong stock ranking by change",
        description="Hong Kong listed stocks ranked by day change, highest first.",
        url=EM_CLIST,
        parser="em_clist",
        params=(_COUNT_100,),
        static={"pn": 1, "po": 1, "np": 1, "fltt": 2, "invt": 2, "fid": "f3",
                "fs": "m:116+t:3", "fields": "f2,f3,f12,f14"},
        columns=(Column("code", "Code"), Column("name", "Name"), Column("price", "Last"),
                 Column("change_pct", "Change %")),
        ttl_s=60,
    ),
    Endpoint(
        id="em_clist_cn_indices",
        provider="Eastmoney",
        title="Shanghai index list by change",
        description="Indices of the Shanghai market index list, ranked by day change.",
        url=EM_CLIST,
        parser="em_clist",
        params=(_COUNT_100,),
        static={"pn": 1, "po": 1, "np": 1, "fltt": 2, "invt": 2, "fid": "f3",
                "fs": "m:1+s:2", "fields": "f2,f3,f12,f14"},
        columns=(Column("code", "Code"), Column("name", "Name"), Column("price", "Last"),
                 Column("change_pct", "Change %")),
        ttl_s=60,
    ),
    Endpoint(
        id="em_northbound_flow",
        provider="Eastmoney",
        title="Stock Connect daily flow",
        description="Latest day net flow per Stock Connect channel (Hong Kong to Shanghai and Shenzhen, and back). Units as published.",
        url=EM_KAMT,
        parser="em_kamt",
        static={"fields1": "f1,f2,f3,f4", "fields2": "f51,f52,f53,f54,f55,f56"},
        columns=(Column("channel", "Channel"), Column("net_in", "Day net in"),
                 Column("remaining", "Remaining quota"), Column("threshold", "Daily quota"),
                 Column("date", "Date")),
        ttl_s=300,
    ),
    _rpt_endpoint(
        "em_rpt_cn_gdp", "China GDP (quarterly)", "RPT_ECONOMY_GDP",
        (("REPORT_DATE", "Report date"), ("TIME", "Period"), ("DOMESTICL_PRODUCT_BASE", "GDP (100 mn yuan)"),
         ("SUM_SAME", "YoY %")),
        "China GDP by quarter from the Eastmoney datacenter (National Bureau of Statistics series).",
    ),
    _rpt_endpoint(
        "em_rpt_cn_cpi", "China CPI (monthly)", "RPT_ECONOMY_CPI",
        (("REPORT_DATE", "Report date"), ("TIME", "Period"), ("NATIONAL_SAME", "National YoY %"),
         ("CITY_SAME", "Urban YoY %"), ("RURAL_SAME", "Rural YoY %")),
        "China consumer price index by month, year-on-year rates.",
    ),
    _rpt_endpoint(
        "em_rpt_cn_ppi", "China PPI (monthly)", "RPT_ECONOMY_PPI",
        (("REPORT_DATE", "Report date"), ("TIME", "Period"), ("BASE_SAME", "YoY %"),
         ("BASE", "Index (year earlier = 100)")),
        "China producer price index by month: year-on-year rate and index level (year earlier = 100).",
    ),
    _rpt_endpoint(
        "em_rpt_cn_pmi", "China PMI (monthly)", "RPT_ECONOMY_PMI",
        (("REPORT_DATE", "Report date"), ("TIME", "Period"), ("MAKE_INDEX", "Manufacturing"),
         ("NMAKE_INDEX", "Non-manufacturing")),
        "China official manufacturing and non-manufacturing PMI by month.",
    ),
    _rpt_endpoint(
        "em_rpt_cn_m2", "China money supply (monthly)", "RPT_ECONOMY_CURRENCY_SUPPLY",
        (("REPORT_DATE", "Report date"), ("TIME", "Period"), ("BASIC_CURRENCY", "M0"),
         ("CURRENCY", "M1"), ("FREE_CASH", "M2"), ("FREE_CASH_SAME", "M2 YoY %")),
        "China money supply M0, M1 and M2 by month (100 mn yuan).",
    ),
    _rpt_endpoint(
        "em_rpt_cn_house_price", "China 70-city house prices", "RPT_ECONOMY_HOUSE_PRICE",
        (("REPORT_DATE", "Report date"), ("CITY", "City"), ("FIRST_COMHOUSE_SAME", "New, YoY index"),
         ("SECOND_HOUSE_SAME", "Resale, YoY index")),
        "Monthly house price indices by city, year-on-year (base 100 a year earlier).",
        count=30,
    ),
    Endpoint(
        id="sina_quote_cn",
        provider="Sina",
        title="Quote line (A-share index or stock)",
        description="Sina quote line for Shanghai and Shenzhen codes, comma-separated (sh000001, sz399001, sh600519).",
        url=SINA_QUOTE,
        parser="sina_quote",
        params=(_SINA_SYMBOL,),
        encoding="gbk",
        referer=SINA_REFERER,
        columns=_SINA_CN_LABELS,
        ttl_s=30,
    ),
    Endpoint(
        id="sina_kline_cn_daily",
        provider="Sina",
        title="Daily K-line (Sina)",
        description="Latest daily bars for one China index or stock from the Sina market data service (unadjusted).",
        url=SINA_KLINE,
        parser="sina_kline",
        params=(
            ParamSpec("symbol", "Symbol", "text", "symbol", default="sh000001", required=True),
            ParamSpec("count", "Bars", "int", "datalen", default=60, minimum=1, maximum=1023),
        ),
        static={"scale": 240, "ma": "no"},
        columns=tuple(Column(k, k.capitalize()) for k in ("day", "open", "high", "low", "close", "volume")),
        ttl_s=900,
    ),
    Endpoint(
        id="sina_kline_cn_60m",
        provider="Sina",
        title="60-minute K-line (Sina)",
        description="Latest 60-minute bars for one China index or stock from the Sina market data service.",
        url=SINA_KLINE,
        parser="sina_kline",
        params=(
            ParamSpec("symbol", "Symbol", "text", "symbol", default="sz399001", required=True),
            ParamSpec("count", "Bars", "int", "datalen", default=60, minimum=1, maximum=1023),
        ),
        static={"scale": 60, "ma": "no"},
        columns=tuple(Column(k, k.capitalize()) for k in ("day", "open", "high", "low", "close", "volume")),
        ttl_s=300,
    ),
    Endpoint(
        id="sina_quote_us",
        provider="Sina",
        title="US stock quote line",
        description="Sina quote line for a US stock (gb_ prefix). Fields are listed by position as Sina publishes them.",
        url=SINA_QUOTE,
        parser="sina_quote",
        params=(ParamSpec("symbol", "Symbol", "text", "list", default="gb_aapl", required=True),),
        encoding="gbk",
        referer=SINA_REFERER,
        columns=(Column("name", "Name"), Column("price", "Last"), Column("change_pct", "Change %"),
                 Column("time", "Time"), Column("change", "Change")),
        ttl_s=30,
    ),
    Endpoint(
        id="sina_quote_hk",
        provider="Sina",
        title="Hong Kong index quote line",
        description="Sina quote line for a Hong Kong index (rt_hk prefix). Fields are listed by position as Sina publishes them.",
        url=SINA_QUOTE,
        parser="sina_quote",
        params=(ParamSpec("symbol", "Symbol", "text", "list", default="rt_hkHSI", required=True),),
        encoding="gbk",
        referer=SINA_REFERER,
        columns=(Column("code", "Code"), Column("name", "Name"), Column("open", "Open"),
                 Column("prev_close", "Prev close"), Column("high", "High"), Column("low", "Low"),
                 Column("price", "Last"), Column("change", "Change"), Column("change_pct", "Change %"),
                 Column("date", "Date"), Column("time", "Time")),
        ttl_s=30,
    ),
    Endpoint(
        id="sina_quote_futures",
        provider="Sina",
        title="Futures quote line",
        description="Sina quote line for an overseas futures contract (hf_ prefix), fields by position.",
        url=SINA_QUOTE,
        parser="sina_quote",
        params=(ParamSpec("symbol", "Symbol", "text", "list", default="hf_CL", required=True),),
        encoding="gbk",
        referer=SINA_REFERER,
        columns=(Column("price", "Last"),),
        ttl_s=30,
    ),
    Endpoint(
        id="sina_quote_fx",
        provider="Sina",
        title="FX quote line",
        description="Sina quote line for a currency pair (fx_ prefix), fields by position.",
        url=SINA_QUOTE,
        parser="sina_quote",
        params=(ParamSpec("symbol", "Symbol", "text", "list", default="fx_susdcny", required=True),),
        encoding="gbk",
        referer=SINA_REFERER,
        columns=(Column("time", "Time"),),
        ttl_s=30,
    ),
)

ENDPOINTS_BY_ID: dict[str, Endpoint] = {e.id: e for e in ENDPOINTS}

_SINA_QUOTE_LABELS: dict[str, dict[int, str]] = {
    "sh": {0: "name", 1: "open", 2: "prev_close", 3: "price", 4: "high", 5: "low", 8: "volume", 9: "amount"},
    "sz": {0: "name", 1: "open", 2: "prev_close", 3: "price", 4: "high", 5: "low", 8: "volume", 9: "amount"},
    "gb": {0: "name", 1: "price", 2: "change_pct", 3: "time", 4: "change"},
    "rt": {0: "code", 1: "name", 2: "open", 3: "prev_close", 4: "high", 5: "low", 6: "price", 7: "change",
           8: "change_pct", 17: "date", 18: "time"},
}
_SINA_DATE_TIME = {"sh": (30, 31), "sz": (30, 31)}


class EndpointError(Exception):
    """A caller error (unknown endpoint or invalid parameter). Never a provider failure."""


def endpoint_catalogue() -> list[dict[str, Any]]:
    """The public catalogue: one row per endpoint with its parameters (no network)."""
    rows = []
    for e in ENDPOINTS:
        rows.append({
            "id": e.id,
            "provider": e.provider,
            "title": e.title,
            "description": e.description,
            "columns": [{"key": c.key, "label": c.label} for c in e.columns],
            "params": [
                {"name": p.name, "label": p.label, "kind": p.kind, "default": _default_text(p),
                 "help": p.help, "required": p.required}
                for p in e.params
            ],
            "ttl_s": e.ttl_s,
        })
    return rows


def _default_text(spec: ParamSpec) -> Any:
    if spec.default in ("today", "one_year_ago"):
        today = datetime.now(UTC).date()
        return (today if spec.default == "today" else today - timedelta(days=365)).isoformat()
    return spec.default


def _resolve(spec: ParamSpec, raw: Any) -> Any:
    value = raw if raw not in (None, "") else _default_text(spec)
    if value is None or value == "":
        if spec.required:
            raise EndpointError(f"{spec.label} is required.")
        return None
    text = str(value).strip()
    if spec.kind == "date":
        if not _DATE.match(text):
            raise EndpointError(f"{spec.label} must be YYYY-MM-DD, got '{text}'.")
        try:
            return date.fromisoformat(text)
        except ValueError as exc:
            raise EndpointError(f"{spec.label} is not a real date: '{text}'.") from exc
    if spec.kind == "int":
        try:
            number = int(text)
        except ValueError as exc:
            raise EndpointError(f"{spec.label} must be a whole number, got '{text}'.") from exc
        if spec.minimum is not None and number < spec.minimum:
            raise EndpointError(f"{spec.label} must be at least {spec.minimum}.")
        if spec.maximum is not None and number > spec.maximum:
            raise EndpointError(f"{spec.label} must be at most {spec.maximum}.")
        return number
    if spec.name == "secid" and not _SECID.match(text):
        raise EndpointError("Market code must look like 1.000001 or 116.00700.")
    if spec.name != "secid" and not _SYMBOL.match(text):
        raise EndpointError(f"{spec.label} may contain letters, digits, dot, dash and comma only.")
    return text


def build_request(endpoint: Endpoint, params: dict[str, Any]) -> tuple[dict[str, Any], dict[str, str]]:
    """Query parameters and headers for one endpoint. Raises EndpointError for bad input."""
    query: dict[str, Any] = dict(endpoint.static)
    for spec in endpoint.params:
        value = _resolve(spec, params.get(spec.name))
        if value is None:
            continue
        if isinstance(value, date):
            query[spec.query] = value.strftime("%Y%m%d") if spec.query in ("beg", "end") else value.isoformat()
        else:
            query[spec.query] = value
    headers = {"User-Agent": USER_AGENT}
    if endpoint.referer:
        headers["Referer"] = endpoint.referer
    if endpoint.parser == "sina_quote":
        return {"list": query.pop("list")}, headers
    return query, headers


async def _fetch(endpoint: Endpoint, query: dict[str, Any], headers: dict[str, str]) -> tuple[Any | None, str | None]:
    """GET the endpoint. Returns (payload, error). JSON for Eastmoney and Sina K-lines, text for quote lines."""
    try:
        async with httpx.AsyncClient(timeout=TIMEOUT_S, headers=headers, follow_redirects=True) as client:
            response = await client.get(endpoint.url, params=query)
    except httpx.HTTPError as exc:
        return None, f"unreachable ({type(exc).__name__})"
    if response.status_code != 200:
        return None, f"HTTP {response.status_code}"
    if endpoint.parser == "sina_quote" or endpoint.encoding != "utf-8":
        return response.content.decode(endpoint.encoding, errors="replace"), None
    try:
        return response.json(), None
    except ValueError:
        return None, "response was not JSON"


def _num(value: Any) -> float | None:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value) if value == value else None
    text = str(value).strip()
    if text in ("", "-", "--"):
        return None
    try:
        return float(text)
    except ValueError:
        return None


def parse_kline(payload: Any) -> tuple[list[dict[str, Any]], str | None, str | None]:
    """Eastmoney K-line: ``data.klines`` holds ``date,open,close,high,low,volume,amount`` strings."""
    data = payload.get("data") if isinstance(payload, dict) else None
    lines = data.get("klines") if isinstance(data, dict) else None
    if not lines:
        return [], None, _message(payload)
    rows = []
    for line in lines:
        cells = str(line).split(",")
        if len(cells) < len(KLINE_COLUMNS):
            continue
        row: dict[str, Any] = {"date": cells[0]}
        for key, cell in zip(KLINE_COLUMNS[1:], cells[1:], strict=False):
            row[key] = _num(cell)
        rows.append(row)
    return rows, (rows[-1]["date"] if rows else None), None


def parse_quote(payload: Any) -> tuple[list[dict[str, Any]], str | None, str | None]:
    """Eastmoney quote: integer prices are scaled by ``f59`` decimal places; ``-`` becomes null."""
    data = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(data, dict):
        return [], None, _message(payload)
    decimals = data.get("f59")
    scale = 10 ** decimals if isinstance(decimals, int) and 0 <= decimals <= 6 else 1

    def scaled(key: str) -> float | None:
        value = _num(data.get(key))
        return None if value is None else round(value / scale, decimals if isinstance(decimals, int) else 4)

    row = {
        "code": data.get("f57"),
        "name": data.get("f58"),
        "price": scaled("f43"),
        "open": scaled("f46"),
        "high": scaled("f44"),
        "low": scaled("f45"),
        "prev_close": scaled("f60"),
        "change_pct": None if _num(data.get("f170")) is None else round(_num(data.get("f170")) / 100, 2),
        "volume": _num(data.get("f47")),
        "amount": _num(data.get("f48")),
    }
    if row["price"] is None and row["name"] is None:
        return [], None, _message(payload)
    return [row], None, None


def parse_clist(payload: Any) -> tuple[list[dict[str, Any]], str | None, str | None]:
    """Eastmoney ranking: ``data.diff`` rows with f2 price, f3 change %, f12 code and f14 name (scaled by fltt=2)."""
    data = payload.get("data") if isinstance(payload, dict) else None
    diff = data.get("diff") if isinstance(data, dict) else None
    if not isinstance(diff, list) or not diff:
        return [], None, _message(payload)
    rows = [
        {"code": str(r.get("f12") or ""), "name": r.get("f14"), "price": _num(r.get("f2")),
         "change_pct": _num(r.get("f3"))}
        for r in diff if isinstance(r, dict)
    ]
    return rows, None, None


def parse_kamt(payload: Any) -> tuple[list[dict[str, Any]], str | None, str | None]:
    """Eastmoney Stock Connect flow: one dict per channel under ``data``; amounts as published."""
    data = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(data, dict) or not data:
        return [], None, _message(payload)
    rows = []
    for channel, values in data.items():
        if not isinstance(values, dict):
            continue
        rows.append({
            "channel": channel,
            "net_in": _num(values.get("dayNetAmtIn")),
            "remaining": _num(values.get("dayAmtRemain")),
            "threshold": _num(values.get("dayAmtThreshold")),
            "date": values.get("date2"),
        })
    latest = next((r["date"] for r in rows if r["date"]), None)
    return rows, latest, None


def parse_report(payload: Any, columns: tuple[Column, ...]) -> tuple[list[dict[str, Any]], str | None, str | None]:
    """Eastmoney datacenter report: ``result.data`` rows; only the catalogue's columns are kept."""
    result = payload.get("result") if isinstance(payload, dict) else None
    records = result.get("data") if isinstance(result, dict) else None
    if not isinstance(records, list) or not records:
        return [], None, _message(payload)
    keys = [c.key for c in columns]
    rows = []
    for rec in records:
        if not isinstance(rec, dict):
            continue
        row: dict[str, Any] = {}
        for key in keys:
            value = rec.get(key)
            if key == "REPORT_DATE" and isinstance(value, str):
                value = value[:10]
            row[key] = value if value not in ("",) else None
        rows.append(row)
    latest = next((str(r.get("REPORT_DATE")) for r in rows if r.get("REPORT_DATE")), None)
    return rows, latest, None


def parse_sina_kline(payload: Any) -> tuple[list[dict[str, Any]], str | None, str | None]:
    """Sina K-line JSON: a list of ``{day, open, high, low, close, volume}`` objects."""
    if not isinstance(payload, list) or not payload:
        return [], None, "Sina returned no bars for this symbol"
    rows = []
    for bar in payload:
        if not isinstance(bar, dict):
            continue
        rows.append({
            "day": bar.get("day"),
            "open": _num(bar.get("open")),
            "high": _num(bar.get("high")),
            "low": _num(bar.get("low")),
            "close": _num(bar.get("close")),
            "volume": _num(bar.get("volume")),
        })
    return rows, (rows[-1]["day"] if rows else None), None


_SINA_LINE = re.compile(r'var hq_str_([A-Za-z0-9_]+)="([^"]*)";')


_SINA_TEXT_KEYS = frozenset({"name", "code", "date", "time", "symbol"})


def _sina_prefix(symbol: str) -> str:
    """``gb_aapl`` -> ``gb``; ``sh000001`` -> ``sh``; ``rt_hkHSI`` -> ``rt``; ``hf_CL`` -> ``hf``."""
    return symbol.split("_", 1)[0] if "_" in symbol else symbol[:2]


def parse_sina_quote(text: str) -> tuple[list[dict[str, Any]], str | None, str | None]:
    """Sina quote lines. Known positions get labels; every other field is kept as ``field_<index>``, never guessed."""
    rows: list[dict[str, Any]] = []
    as_of: str | None = None
    for symbol, body in _SINA_LINE.findall(text or ""):
        fields = body.split(",")
        if not body.strip() or len(fields) < 2:
            continue
        prefix = _sina_prefix(symbol)
        labels = _SINA_QUOTE_LABELS.get(prefix, {})
        row: dict[str, Any] = {"symbol": symbol}
        for index, value in enumerate(fields):
            key = labels.get(index, f"field_{index}")
            number = _num(value)
            row[key] = number if number is not None and key not in _SINA_TEXT_KEYS else (value or None)
        if prefix in _SINA_DATE_TIME and len(fields) > _SINA_DATE_TIME[prefix][1]:
            day_index, time_index = _SINA_DATE_TIME[prefix]
            row["date"], row["time"] = fields[day_index], fields[time_index]
            as_of = fields[day_index]
        if prefix == "rt" and len(fields) > 18:
            as_of = fields[17]
        rows.append(row)
    if not rows:
        return [], None, "Sina returned an empty quote line (unknown symbol or market closed)"
    return rows, as_of, None


def _message(payload: Any) -> str:
    if isinstance(payload, dict):
        for key in ("message", "msg"):
            if payload.get(key):
                return f"Provider message: {str(payload[key])[:160]}"
    return "The provider returned no rows for this request"


def parse_payload(endpoint: Endpoint, payload: Any) -> tuple[list[dict[str, Any]], str | None, str | None]:
    if endpoint.parser == "em_kline":
        return parse_kline(payload)
    if endpoint.parser == "em_quote":
        return parse_quote(payload)
    if endpoint.parser == "em_clist":
        return parse_clist(payload)
    if endpoint.parser == "em_kamt":
        return parse_kamt(payload)
    if endpoint.parser == "em_report":
        return parse_report(payload, endpoint.columns)
    if endpoint.parser == "sina_kline":
        return parse_sina_kline(payload)
    if endpoint.parser == "sina_quote":
        return parse_sina_quote(str(payload or ""))
    return [], None, f"No parser for {endpoint.parser}"


async def run_endpoint(endpoint: Endpoint, params: dict[str, Any]) -> dict[str, Any]:
    """Run one endpoint. Returns a dict with status, rows, columns, request and as_of (never raises for providers)."""
    query, headers = build_request(endpoint, params)
    key = {"cn_endpoint": endpoint.id, "query": sorted((k, str(v)) for k, v in query.items())}
    cached = gd.cache_get(key, endpoint.ttl_s)
    if isinstance(cached, dict):
        return {**cached, "from_cache": True}
    payload, error = await _fetch(endpoint, query, headers)
    now = datetime.now(UTC).isoformat()
    request = {"method": "GET", "url": endpoint.url, "params": query, "headers": {k: v for k, v in headers.items() if k != "User-Agent"}}
    if error is not None:
        return {"status": "provider_unavailable", "reason": f"{endpoint.provider} did not answer ({error}).",
                "rows": [], "as_of": None, "fetched_at": now, "request": request, "from_cache": False}
    rows, as_of, reason = parse_payload(endpoint, payload)
    if not rows:
        return {"status": "no_data", "reason": reason or "The provider returned no rows.", "rows": [],
                "as_of": None, "fetched_at": now, "request": request, "from_cache": False}
    result = {"status": "ok", "reason": None, "rows": rows, "as_of": as_of, "fetched_at": now,
              "request": request, "from_cache": False}
    gd.cache_put(key, {k: v for k, v in result.items() if k != "from_cache"})
    return result


__all__ = [
    "ENDPOINTS",
    "ENDPOINTS_BY_ID",
    "EndpointError",
    "build_request",
    "endpoint_catalogue",
    "parse_kline",
    "parse_quote",
    "parse_clist",
    "parse_kamt",
    "parse_report",
    "parse_sina_kline",
    "parse_sina_quote",
    "run_endpoint",
]
