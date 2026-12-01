"""FINRA consolidated short interest (settlement-dated, keyless).

DATA PIPELINE:
    Source: https://cdn.finra.org/equity/otcmarket/biweekly/shrt<YYYYMMDD>.csv
    FINRA publishes one pipe-delimited file per settlement date. Settlement
    dates fall mid-month and at month end, moved off weekends and holidays.
    A date that is not published yet (or never was) answers 403/404.
    Each row carries the settlement date, the shares currently short, the
    previous settlement's shares short and the average daily volume. Free, no key.

Every value this module returns carries its settlement date. Nothing is
filled in for a symbol the file does not list: that is reported as
``not_listed``, never as zero shares short.
"""

from __future__ import annotations

import calendar
import re
import time
from datetime import date, datetime, timedelta, timezone
from typing import Any

import httpx

from showme.engine.core.base_data_source import BaseDataSource, DataKind, DataRequest, DataSourceError

FINRA_SHORT_INTEREST_BASE = "https://cdn.finra.org/equity/otcmarket/biweekly"
SOURCE_LABEL = "FINRA consolidated short interest"

# Settlement files are refreshed twice a month; a six-hour cache is ample and keeps
# several panes asking for different tickers from re-downloading a 2 MB file.
_CACHE_TTL_S = 6 * 3600.0
# Probe budget for finding the newest published settlement file.
_MAX_PROBES = 12
_NOT_PUBLISHED = frozenset({403, 404})

_COLUMN_ALIASES: dict[str, tuple[str, ...]] = {
    "settlement": ("settlementdate",),
    "symbol": ("symbolcode", "symbol"),
    "shares_short": ("currentshortpositionquantity",),
    "shares_prior": ("previousshortpositionquantity",),
    "adv": ("averagedailyvolumequantity",),
    "dtc": ("daystocoverquantity", "dayscoverquantity"),
    "market": ("marketclasscode",),
}


def _norm_header(text: str) -> str:
    return "".join(ch for ch in text.strip().lower() if ch.isalnum())


def normalize_symbol(symbol: str) -> str:
    """Key used to match a symbol: FINRA writes share classes without punctuation (BRKB),
    market data writes them with a dot or dash (BRK.B, BRK-B)."""
    return re.sub(r"[.\-]", "", str(symbol or "").strip().upper())


def _iso_date(text: str) -> str | None:
    raw = (text or "").strip()
    for fmt in ("%Y-%m-%d", "%Y%m%d"):
        try:
            return datetime.strptime(raw, fmt).date().isoformat()
        except ValueError:
            continue
    return None


def _int(text: str | None) -> int | None:
    raw = (text or "").strip().replace(",", "")
    if not raw:
        return None
    try:
        return int(float(raw))
    except ValueError:
        return None


def _float(text: str | None) -> float | None:
    raw = (text or "").strip().replace(",", "")
    if not raw:
        return None
    try:
        out = float(raw)
    except ValueError:
        return None
    return out if out == out and out not in (float("inf"), float("-inf")) else None


def parse_short_interest_file(text: str) -> list[dict[str, Any]]:
    """Parse one FINRA settlement file into row dicts. Raises on an unexpected header."""
    lines = [ln for ln in (text or "").splitlines() if ln.strip()]
    if not lines:
        return []
    header_line = lines[0]
    delim = "|" if header_line.count("|") >= header_line.count(",") else ","
    header = [_norm_header(h) for h in header_line.split(delim)]
    idx: dict[str, int] = {}
    for key, aliases in _COLUMN_ALIASES.items():
        for alias in aliases:
            if alias in header:
                idx[key] = header.index(alias)
                break
    required = ("settlement", "symbol", "shares_short")
    if any(k not in idx for k in required):
        raise DataSourceError("finra_short_interest: file header does not match the consolidated short-interest layout")

    def cell(parts: list[str], key: str) -> str | None:
        pos = idx.get(key)
        if pos is None or pos >= len(parts):
            return None
        return parts[pos]

    rows: list[dict[str, Any]] = []
    for ln in lines[1:]:
        parts = ln.split(delim)
        symbol = normalize_symbol(cell(parts, "symbol") or "")
        settlement = _iso_date(cell(parts, "settlement") or "")
        shares = _int(cell(parts, "shares_short"))
        if not symbol or settlement is None or shares is None:
            continue
        market = (cell(parts, "market") or "").strip() or None
        rows.append({
            "symbol": symbol,
            "settlement_date": settlement,
            "shares_short": shares,
            "shares_short_prior": _int(cell(parts, "shares_prior")),
            "average_daily_volume": _int(cell(parts, "adv")),
            "days_to_cover": _float(cell(parts, "dtc")),
            "market_class": market,
        })
    return rows


def candidate_settlement_dates(today: date, months: int = 3) -> list[date]:
    """Weekday dates (mid-month and month end, backed off up to three days) newest first.

    Settlement dates never fall on a weekend, so weekend candidates are skipped.
    Only dates on or before ``today`` are considered.
    """
    bases: list[date] = []
    year, month = today.year, today.month
    for back_months in range(months + 1):
        m, y = month - back_months, year
        while m <= 0:
            m += 12
            y -= 1
        last = calendar.monthrange(y, m)[1]
        bases.extend([date(y, m, 15), date(y, m, last)])
    out: set[date] = set()
    for base in bases:
        if base > today:
            continue
        for back in range(4):
            day = base - timedelta(days=back)
            if day.weekday() < 5 and day <= today:
                out.add(day)
    return sorted(out, reverse=True)


def settlement_file_url(settlement: date, base_url: str = FINRA_SHORT_INTEREST_BASE) -> str:
    return f"{base_url}/shrt{settlement.strftime('%Y%m%d')}.csv"


def _age_days(settlement_iso: str, as_of: date) -> int | None:
    try:
        return (as_of - date.fromisoformat(settlement_iso)).days
    except ValueError:
        return None


class FINRAShortInterest(BaseDataSource):
    """Reads the newest published FINRA consolidated short-interest file for one symbol."""

    name = "finra_short_interest"
    supported_kinds = (DataKind.OTHER,)
    rate_limit_rps = 1.0
    requires_api_key = False

    def __init__(self, config: dict[str, Any] | None = None, *, transport: Any = None) -> None:
        super().__init__(config)
        self.base_url = (config or {}).get("base_url", FINRA_SHORT_INTEREST_BASE)
        self._transport = transport
        self._client: httpx.AsyncClient | None = None
        self._files: dict[str, tuple[float, list[dict[str, Any]]]] = {}
        self._newest: tuple[float, str] | None = None

    async def _client_(self) -> httpx.AsyncClient:
        if self._client is None:
            kwargs: dict[str, Any] = {
                "timeout": 10,
                "follow_redirects": True,
                "headers": {"User-Agent": "ShowMe dev showme@example.com", "Accept": "text/csv,text/plain"},
            }
            if self._transport is not None:
                kwargs["transport"] = self._transport
            self._client = httpx.AsyncClient(**kwargs)
        return self._client

    async def _newest_file(self, today: date) -> tuple[str, list[dict[str, Any]]]:
        """(settlement iso date, rows) for the newest published settlement file."""
        now = time.monotonic()
        if self._newest is not None and now - self._newest[0] < _CACHE_TTL_S:
            cached = self._files.get(self._newest[1])
            if cached is not None:
                return self._newest[1], cached[1]
        client = await self._client_()
        probes = 0
        for settlement in candidate_settlement_dates(today):
            if probes >= _MAX_PROBES:
                break
            probes += 1
            iso = settlement.isoformat()
            cached = self._files.get(iso)
            if cached is not None and now - cached[0] < _CACHE_TTL_S:
                self._newest = (now, iso)
                return iso, cached[1]
            try:
                resp = await client.get(settlement_file_url(settlement, self.base_url))
            except httpx.HTTPError as exc:
                raise DataSourceError(f"finra_short_interest: {str(exc) or type(exc).__name__}") from exc
            if resp.status_code in _NOT_PUBLISHED:
                continue
            if resp.status_code != 200:
                raise DataSourceError(f"finra_short_interest: HTTP {resp.status_code} for settlement {iso}")
            rows = parse_short_interest_file(resp.text)
            self._files[iso] = (now, rows)
            self._newest = (now, iso)
            return iso, rows
        raise DataSourceError("finra_short_interest: no published settlement file found in the probe window")

    async def short_interest_for(self, symbol: str, *, today: date | None = None) -> dict[str, Any]:
        """Short interest for one symbol from the newest published settlement file.

        Status is ``ok`` (with settlement date and source URL), ``not_listed`` (the file
        has no row for the symbol) or ``unavailable`` (no file could be read).
        """
        as_of = today or datetime.now(timezone.utc).date()
        want = normalize_symbol(symbol)
        try:
            settlement_iso, rows = await self._newest_file(as_of)
        except DataSourceError as exc:
            return {"status": "unavailable", "symbol": want, "settlement_date": None,
                    "source": SOURCE_LABEL, "source_url": None, "reason": str(exc)}
        source_url = settlement_file_url(date.fromisoformat(settlement_iso), self.base_url)
        matched = [r for r in rows if r["symbol"] == want]
        if not matched:
            return {"status": "not_listed", "symbol": want, "settlement_date": settlement_iso,
                    "source": SOURCE_LABEL, "source_url": source_url,
                    "age_days": _age_days(settlement_iso, as_of),
                    "shares_short": None, "shares_short_prior": None, "average_daily_volume": None,
                    "days_to_cover_published": None, "market_classes": [],
                    "reason": f"{want} is not listed in the FINRA file for settlement date {settlement_iso}."}
        shares = sum(r["shares_short"] for r in matched)
        priors = [r["shares_short_prior"] for r in matched]
        prior = sum(priors) if all(p is not None for p in priors) else None
        advs = [r["average_daily_volume"] for r in matched]
        adv = sum(advs) if all(a is not None for a in advs) else None
        # Days to cover is taken as published only for a single listing; several
        # market-class rows are summed and the ratio is then computed, labelled as such.
        published = matched[0]["days_to_cover"] if len(matched) == 1 else None
        return {
            "status": "ok",
            "symbol": want,
            "settlement_date": settlement_iso,
            "source": SOURCE_LABEL,
            "source_url": source_url,
            "age_days": _age_days(settlement_iso, as_of),
            "shares_short": shares,
            "shares_short_prior": prior,
            "average_daily_volume": adv,
            "days_to_cover_published": published,
            "market_classes": sorted({r["market_class"] for r in matched if r["market_class"]}),
            "reason": None,
        }

    async def fetch(self, request: DataRequest) -> Any:
        symbol = request.symbols[0] if request.symbols else None
        if not symbol:
            raise DataSourceError("finra_short_interest requires a symbol")
        return await self.short_interest_for(symbol)
