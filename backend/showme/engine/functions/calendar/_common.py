"""Shared plumbing for functions that read the Awareness markets service.

Every helper here follows the honesty rules of the showme <-> Awareness
payload contract: failures become ``provider_unavailable`` with the client's
reason, stale providers flip ``live`` off, and nothing is ever invented.
"""

from __future__ import annotations

import asyncio
import math
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import date, datetime, timezone
from typing import Any

import pandas as pd

from showme.engine.core.base_function import FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.data_sources.awareness import (
    AwarenessClient,
    AwarenessResponse,
    AwarenessUnavailable,
    get_awareness_client,
)
from showme.engine.data_sources.awareness.freshness import dataset_freshness, with_dataset_freshness

PROVIDER = "awareness"
NO_LIVE_SOURCE = "no_live_source"
UNAVAILABLE_NEXT_ACTION = "Start awareness-markets (SHOWME_AWARENESS_HOME) and retry."

_COUNTRY_ALIASES = {"UK": "GB", "EZ": "EU"}
_IMPORTANCE_WORDS = {"low": 1, "medium": 2, "high": 3}


def utc_today() -> date:
    return datetime.now(timezone.utc).date()


def iso_day(value: date) -> str:
    return value.isoformat()


def parse_day(value: Any) -> date | None:
    """Parse ``YYYY-MM-DD`` (or an ISO datetime prefix); anything else is None."""
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    text = str(value or "").strip()
    if not text:
        return None
    try:
        return date.fromisoformat(text[:10])
    except ValueError:
        return None


def parse_int(value: Any, *, default: int, floor: int, ceiling: int) -> int:
    try:
        parsed = int(float(str(value).strip()))
    except (TypeError, ValueError, OverflowError):
        parsed = default
    return max(floor, min(ceiling, parsed))


def parse_float(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        parsed = float(str(value).strip())
    except (TypeError, ValueError):
        return None
    if parsed != parsed or parsed in (float("inf"), float("-inf")):
        return None
    return parsed


def parse_bool(value: Any, default: bool = False) -> bool:
    if value is None or (isinstance(value, str) and not value.strip()):
        return default
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() in {"1", "true", "yes", "on"}


def parse_csv(value: Any, *, upper: bool = True) -> list[str]:
    if value is None:
        return []
    parts = [str(item) for item in value] if isinstance(value, (list, tuple, set)) else str(value).split(",")
    out: list[str] = []
    for part in parts:
        token = part.strip()
        if not token:
            continue
        token = token.upper() if upper else token.lower()
        if token not in out:
            out.append(token)
    return out


def country_codes(value: Any) -> list[str]:
    """CSV of country tokens mapped onto awareness ISO-2 codes. ALL or empty means no filter."""
    codes: list[str] = []
    for token in parse_csv(value):
        if token == "ALL":
            return []
        code = _COUNTRY_ALIASES.get(token, token)
        if code not in codes:
            codes.append(code)
    return codes


def importance_level(value: Any, default: int = 1) -> int:
    if isinstance(value, str) and value.strip().lower() in _IMPORTANCE_WORDS:
        return _IMPORTANCE_WORDS[value.strip().lower()]
    return parse_int(value, default=default, floor=1, ceiling=3)


def client_for(fn: Any) -> AwarenessClient:
    """Injected test seam (``fn._awareness``) or the process-wide client."""
    injected = getattr(fn, "_awareness", None)
    return injected if injected is not None else get_awareness_client()


async def aw_freshness(fn: Any, *datasets: str) -> list[dict[str, Any]]:
    """``data.dataset_freshness`` rows for the named Awareness datasets (e.g. ``"econ"``, ``"corp"``).

    Reads the shared, cached ``/status`` snapshot, so calling it from several functions costs one request per minute.
    """
    return await dataset_freshness(client_for(fn), datasets)


async def aw_get(fn: Any, path: str, params: dict[str, Any] | None = None) -> tuple[AwarenessResponse | None, str | None]:
    """GET one awareness endpoint. Returns ``(response, None)`` or ``(None, reason)``."""
    try:
        return await client_for(fn).get(path, params or {}), None
    except AwarenessUnavailable as exc:
        return None, exc.reason


def merge_meta(responses: Iterable[AwarenessResponse], providers: Iterable[str] | None = None) -> dict[str, Any]:
    """Merged provider health across answered awareness calls.

    ``providers`` limits which down or degraded providers count as stale (``stale_providers``);
    the merged provider rows themselves are never filtered.
    """
    scope = frozenset(providers) if providers is not None else None
    merged_providers: list[dict[str, Any]] = []
    seen: set[str] = set()
    notes: list[str] = []
    generated: list[str] = []
    feed_health: Any = None
    stale: list[str] = []
    for resp in responses:
        for item in resp.providers:
            key = f"{item.get('provider')}|{item.get('status')}"
            if key not in seen:
                seen.add(key)
                merged_providers.append(item)
        for note in resp.notes:
            if note not in notes:
                notes.append(note)
        if resp.generated_at:
            generated.append(resp.generated_at)
        if feed_health is None and resp.meta.get("feed_health") is not None:
            feed_health = resp.meta.get("feed_health")
        stale.extend(name for name in resp.stale_providers if scope is None or name in scope)
    return {
        "providers": merged_providers,
        "generated_at": max(generated) if generated else None,
        "notes": notes,
        "feed_health": feed_health,
        "stale_providers": sorted(set(stale)),
    }


def data_meta(responses: Iterable[AwarenessResponse]) -> dict[str, Any]:
    """The ``data.meta`` block that panes embed for ProviderHealthStrip."""
    merged = merge_meta(responses)
    return {key: merged[key] for key in ("providers", "generated_at", "notes", "feed_health")}


def provenance_metadata(
    responses: Iterable[AwarenessResponse],
    *,
    provider_errors: list[str] | None = None,
    extra: dict[str, Any] | None = None,
    providers: Iterable[str] | None = None,
) -> dict[str, Any]:
    """FunctionResult.metadata for an answered awareness call (live or cached)."""
    merged = merge_meta(responses, providers)
    stale = bool(merged["stale_providers"])
    out: dict[str, Any] = {
        "data_mode": "cached_snapshot" if stale else "live_official",
        "live": not stale,
        "provider": PROVIDER,
        "providers": merged["providers"],
        "feed_health": merged["feed_health"],
        "generated_at": merged["generated_at"],
        "notes": merged["notes"],
        "provider_errors": list(provider_errors or []),
    }
    if extra:
        out.update(extra)
    return out


CALENDAR_STALE_AFTER_HOURS = 36.0
_DOWN_PROVIDER_STATUSES = frozenset({"down", "degraded"})


@dataclass(frozen=True)
class CalendarFreshness:
    """Provider freshness of one calendar answer (see ``calendar_freshness``).

    ``warnings`` name every provider that is down, degraded or older than the threshold, with its
    ``last_ok_at``. ``freshness`` is the per-provider block for ``data.freshness``. ``outage`` is set
    only when a provider is down or degraded; it is the reason an empty answer is ``provider_unavailable``.
    """

    warnings: list[str]
    freshness: list[dict[str, Any]]
    stale_providers: list[str]
    outage: str | None

    @property
    def stale(self) -> bool:
        return bool(self.stale_providers)


def _instant(value: Any) -> datetime | None:
    text = str(value or "").strip()
    if not text:
        return None
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


# Providers behind each event type, per market. Borsa Istanbul symbols (.IS) get their company
# calendar from KAP; every other symbol from the US pipelines (Zacks, Yahoo, SEC, Nasdaq, ...).
_US_PROVIDERS_BY_TYPE: dict[str, frozenset[str]] = {
    "earnings": frozenset({"corp.zacks", "corp.yahoo", "corp.sec_earnings", "corp.reconcile", "corp.nasdaq",
                           "corp.alphavantage", "corp.finnhub"}),
    "dividend": frozenset({"corp.zacks_actions", "corp.nasdaq", "corp.yahoo"}),
    "split": frozenset({"corp.zacks_actions", "corp.nasdaq"}),
    "ipo": frozenset({"corp.sec_ipo", "corp.nasdaq"}),
    "filing": frozenset({"corp.sec_filings", "corp.sec_submissions"}),
}
_KAP_PROVIDERS_BY_TYPE: dict[str, frozenset[str]] = {
    "earnings": frozenset({"corp.kap_expected"}),
    "dividend": frozenset({"corp.kap"}),
    "split": frozenset({"corp.kap"}),
    "filing": frozenset({"corp.kap"}),
}


def relied_calendar_providers(symbol: str, types: Iterable[str] | None = None) -> frozenset[str] | None:
    """Providers a symbol's calendar answer depends on for the given event types, or None for "all of them".

    ``types`` are the event types the caller asked Awareness for; ``None`` means every type of the
    symbol's market. Types a market does not carry (for example ``ipo`` for a ``.IS`` symbol) add no
    provider. A KAP symbol (``.IS``) does not depend on Nasdaq or SEC, so their outage must not be
    reported against it, and a US symbol does not depend on KAP. An empty symbol returns None.
    """
    sym = str(symbol or "").strip().upper()
    if not sym:
        return None
    table = _KAP_PROVIDERS_BY_TYPE if sym.endswith(".IS") else _US_PROVIDERS_BY_TYPE
    if types is None:
        wanted: Iterable[str] = table.keys()
    else:
        wanted = [types] if isinstance(types, str) else types
    out: set[str] = set()
    for event_type in wanted:
        out |= table.get(str(event_type).strip().lower(), frozenset())
    return frozenset(out)


def provider_family(name: Any) -> str:
    """The provider family behind a health row or a row source.

    ``corp.`` is stripped, then the text before the first ``_`` is taken: ``corp.zacks_actions`` -> ``zacks``,
    ``corp.sec_ipo`` -> ``sec``, ``corp.kap_detail`` -> ``kap``, ``yahoo`` -> ``yahoo``.
    """
    text = str(name or "").strip().lower()
    if text.startswith("corp."):
        text = text[len("corp."):]
    return text.split("_", 1)[0]


def row_families(items: Iterable[Any]) -> frozenset[str] | None:
    """The provider families that back an answer's raw Awareness items, or None when no item names a provider.

    None means unknown: the caller cannot tell which providers its rows came from, so every stale relied-on
    provider counts (the rule before row families existed, which also explains an empty answer as an outage).
    Pass the raw items, not the shaped rows. A caller whose rows all come from outside Awareness passes an
    empty set itself.
    """
    families: set[str] = set()
    for item in items:
        if not isinstance(item, dict):
            continue
        for source in item.get("sources") or []:
            if isinstance(source, dict) and str(source.get("provider") or "").strip():
                families.add(provider_family(source["provider"]))
    return frozenset(families) if families else None


def relied_market_providers(types: Iterable[str], market: str = "all") -> frozenset[str]:
    """Providers a market-wide calendar answer relies on for the event types: the US table, the KAP table, or both.

    ``market`` is ``us`` (US symbols), ``tr`` (Borsa Istanbul, .IS symbols) or ``all`` (the union of both).
    """
    wanted = [types] if isinstance(types, str) else list(types)
    out: set[str] = set()
    if market in ("us", "all"):
        out |= relied_calendar_providers("US", wanted) or frozenset()
    if market in ("tr", "all"):
        out |= relied_calendar_providers("X.IS", wanted) or frozenset()
    return frozenset(out)


def calendar_freshness(
    responses: Iterable[AwarenessResponse],
    *,
    now: datetime | None = None,
    stale_after_hours: float = CALENDAR_STALE_AFTER_HOURS,
    providers: Iterable[str] | None = None,
    row_families: Iterable[str] | None = None,
) -> CalendarFreshness:
    """Inspect ``meta.providers`` of the calendar answers the function relies on.

    A provider is stale when its status is down or degraded, or when its ``last_ok_at`` is older than
    ``stale_after_hours``. Rows are never dropped here; callers label them through ``calendar_metadata``.
    A provider with no ``last_ok_at`` gets no age warning (its age is unknown, not invented).

    ``row_families`` (see ``row_families``) names the provider families that back the answer's rows. A stale
    provider whose family backs at least one row makes the answer a stale snapshot. A stale provider that
    backs no row only adds a coverage warning and leaves ``data_mode`` alone. None keeps the rule that every
    stale relied-on provider counts.
    """
    clock = now or datetime.now(timezone.utc)
    wanted = frozenset(providers) if providers is not None else None
    backing = frozenset(row_families) if row_families is not None else None
    by_name: dict[str, dict[str, Any]] = {}
    for resp in responses:
        for item in resp.providers:
            name = str(item.get("provider") or "").strip()
            if wanted is not None and name not in wanted:
                continue  # not a provider this answer depends on
            if name and name not in by_name:
                by_name[name] = item

    freshness: list[dict[str, Any]] = []
    warnings: list[str] = []
    stale: list[str] = []
    outage_parts: list[str] = []
    for name, item in by_name.items():
        status = str(item.get("status") or "").strip().lower() or "unknown"
        last_ok_raw = item.get("last_ok_at")
        last_ok = _instant(last_ok_raw)
        age = round(max(0.0, (clock - last_ok).total_seconds() / 3600.0), 1) if last_ok else None
        down = status in _DOWN_PROVIDER_STATUSES
        aged = age is not None and age > stale_after_hours
        backs_rows = backing is None or provider_family(name) in backing
        freshness.append({
            "provider": name,
            "status": status,
            "last_ok_at": str(last_ok_raw) if last_ok_raw else None,
            "age_hours": age,
            "stale": down or aged,
            "backs_rows": backs_rows,
        })
        if not (down or aged):
            continue
        last_text = f"last_ok_at {last_ok_raw}" if last_ok_raw else "no last_ok_at recorded"
        if not backs_rows:
            # Down or old, yet no row of this answer comes from it: coverage is missing, the rows are current.
            if down:
                warnings.append(
                    f"{name} is {status} ({last_text}): it contributes no rows to this answer; "
                    "coverage from it is missing."
                )
            else:
                warnings.append(
                    f"{name} {last_text} is {age}h old (threshold {stale_after_hours:g}h): it contributes no rows "
                    "to this answer; coverage from it is missing."
                )
            continue
        stale.append(name)
        if down:
            error = str(item.get("last_error") or "").strip()
            warning = (
                f"{name} is {status} ({last_text}): calendar rows from it are a stale snapshot, "
                "not current."
            )
            if error:
                warning += f" last_error: {error[:160]}"
            warnings.append(warning)
            outage_parts.append(f"{name} {status} ({last_text})")
        else:
            warnings.append(
                f"{name} {last_text} is {age}h old (threshold {stale_after_hours:g}h): "
                "its rows may be out of date."
            )

    outage = None
    if outage_parts:
        outage = (
            "Awareness calendar provider unavailable: " + "; ".join(outage_parts)
            + ". Empty results here reflect the outage, not a quiet calendar."
        )
    return CalendarFreshness(warnings=warnings, freshness=freshness, stale_providers=stale, outage=outage)


def calendar_status(has_rows: bool, fresh: CalendarFreshness) -> tuple[str, str | None]:
    """``(status, reason)``: ``ok`` with rows, ``provider_unavailable`` when a needed provider is down, else ``empty``."""
    if has_rows:
        return "ok", None
    if fresh.outage:
        return "provider_unavailable", fresh.outage
    return "empty", None


def calendar_metadata(
    responses: Iterable[AwarenessResponse],
    fresh: CalendarFreshness,
    *,
    has_rows: bool,
    provider_errors: list[str] | None = None,
    extra: dict[str, Any] | None = None,
    providers: Iterable[str] | None = None,
) -> dict[str, Any]:
    """``provenance_metadata`` plus the freshness flags.

    ``stale`` is true when a relied-on provider is down, degraded or aged out. Rows served while stale
    are a ``cached_snapshot`` with ``live`` false. An empty answer caused by an outage is
    ``provider_unavailable``. ``providers`` scopes the stale check to the providers the caller relies on
    (as ``calendar_freshness`` does), so an unrelated provider's outage does not flip ``data_mode``.
    """
    out = provenance_metadata(responses, provider_errors=provider_errors, extra=extra, providers=providers)
    out["stale"] = fresh.stale
    out["freshness"] = fresh.freshness
    if fresh.stale and has_rows:
        out["data_mode"] = "cached_snapshot"
        out["live"] = False
    elif not fresh.stale:
        # Only a provider that backs a row can make the answer a snapshot; the provenance block alone does not.
        out["data_mode"] = "live_official"
        out["live"] = True
    if not has_rows and fresh.outage:
        out.update({"fallback": True, "live": False, "data_mode": "provider_unavailable"})
    return out


def unavailable_result(
    code: str,
    instrument: Instrument | None,
    reason: str,
    *,
    extra: dict[str, Any] | None = None,
) -> FunctionResult:
    """Honest envelope when awareness could not answer at all."""
    data: dict[str, Any] = {
        "status": "provider_unavailable",
        "reason": reason,
        "rows": [],
        "next_actions": [UNAVAILABLE_NEXT_ACTION],
        "meta": {"providers": [], "generated_at": None, "notes": [], "feed_health": None},
    }
    if extra:
        data.update(extra)
    return FunctionResult(
        code=code,
        instrument=instrument,
        data=data,
        sources=[NO_LIVE_SOURCE],
        warnings=[reason],
        metadata={
            "fallback": True,
            "live": False,
            "data_mode": "provider_unavailable",
            "provider": PROVIDER,
            "provider_errors": [reason],
        },
    )


def provider_name(source: Any) -> str | None:
    """Provider label from a live ProviderRef ``{provider, url, fetched_at, basis}`` or a plain string.

    Awareness returns ``source`` as an object on every holiday row. The UI renders this value as text,
    so the function layer always hands out the provider name, never the object.
    """
    if isinstance(source, dict):
        text = str(source.get("provider") or "").strip()
        return text or None
    if source is None:
        return None
    text = str(source).strip()
    return text or None


def holiday_row(item: dict[str, Any]) -> dict[str, Any]:
    """Awareness holiday record -> the HolidayRow shape of the payload contract.

    ``source`` is the provider name (string). The full ProviderRef stays in ``source_ref``.
    """
    raw_source = item.get("source")
    return {
        "date": item.get("date"),
        "country": item.get("country"),
        "exchange": item.get("exchange"),
        "name": item.get("name"),
        "local_name": item.get("local_name"),
        "kind": item.get("kind"),
        "early_close_time": item.get("early_close_time"),
        "source": provider_name(raw_source),
        "source_ref": dict(raw_source) if isinstance(raw_source, dict) else None,
    }


def _date_value(value: Any) -> str | None:
    """Return an ISO 8601 string for any date-like value.

    BugHunt 2026-05-24: yfinance often hands back calendar values as
    single-element lists like ``[datetime.date(2026, 7, 30)]``. The previous
    implementation fell through to ``str(value)`` and emitted the literal
    Python repr ``"[datetime.date(2026, 7, 30)]"`` into the UI. We now unwrap
    one-element list/tuple/set/Series values and ISO-format each candidate
    before stringifying.
    """
    if value is None:
        return None
    if isinstance(value, (list, tuple, set)):
        for item in value:
            if item is None:
                continue
            converted = _date_value(item)
            if converted:
                return converted
        return None
    if hasattr(value, "tolist"):
        try:
            unwrapped = value.tolist()
        except Exception:
            unwrapped = None
        if isinstance(unwrapped, list):
            return _date_value(unwrapped)
    if hasattr(value, "isoformat"):
        try:
            return value.isoformat()
        except Exception:
            pass
    try:
        if pd.isna(value):
            return None
    except (TypeError, ValueError):
        pass
    text = str(value).strip()
    return text or None


def _scalar_value(value: Any) -> Any:
    if isinstance(value, (list, tuple, set)):
        # BugHunt 2026-05-24: yfinance calendar values are wrapped in
        # single-element lists. Returning them raw made the UI render the
        # literal Python repr instead of a usable scalar/date. Try to ISO
        # the inner date(s) if any; otherwise return the list of normalised
        # scalars so downstream JSON encoding stays safe.
        converted = [_scalar_value(item) for item in value]
        if len(converted) == 1:
            return converted[0]
        return converted
    if isinstance(value, dict):
        return value
    if hasattr(value, "item"):
        try:
            return value.item()
        except Exception:
            pass
    if hasattr(value, "isoformat"):
        return _date_value(value)
    try:
        if pd.isna(value):
            return None
    except (TypeError, ValueError):
        pass
    return value


# ── Awareness payload v2 fields (earnings, economic and market-implied rows) ──

# Earnings fields Awareness v2 adds to corporate-calendar rows. They sit in ``fields``; a top-level
# copy is accepted too. Values pass through as Awareness states them: nothing is derived here.
_EARNINGS_PASSTHROUGH = (
    "eps_estimate_low", "eps_estimate_high", "eps_actual", "eps_surprise", "eps_surprise_pct",
    "revenue_estimate", "revenue_actual", "date_confirmed", "date_sources", "date_conflict",
    "stale", "field_sources", "sec_url", "reported_at",
)


def _field(item: dict[str, Any], key: str) -> Any:
    fields = item.get("fields") if isinstance(item.get("fields"), dict) else {}
    return fields[key] if key in fields else item.get(key)


def earnings_extras(item: dict[str, Any]) -> dict[str, Any]:
    """The v2 earnings fields of one corporate-calendar row, keyed by their Awareness names."""
    return {key: _field(item, key) for key in _EARNINGS_PASSTHROUGH}


def earnings_date_status(item: dict[str, Any], *, kap: bool = False) -> str:
    """Label how far the row's date can be trusted. Never reports an unconfirmed date as confirmed.

    ``deadline`` for KAP legal filing deadlines; ``conflict`` when providers disagree on the date;
    ``reported`` once the report is out; ``unconfirmed`` when Awareness says so; ``confirmed`` only when
    Awareness states ``date_confirmed``; otherwise ``unstated``.
    """
    if kap:
        return "deadline"
    if _field(item, "date_conflict"):
        return "conflict"
    status = str(item.get("status") or "").strip().lower()
    if status == "reported":
        return "reported"
    confirmed = _field(item, "date_confirmed")
    if status == "unconfirmed" or confirmed is False:
        return "unconfirmed"
    if confirmed is True:
        return "confirmed"
    return "unstated"


_ACTUAL_NOTES = {
    "unavailable": (
        "Actual unavailable: the provider published no value for this release. It is not blank by "
        "design and it is not scheduled."
    ),
    "past_no_actual": "Release time has passed; no actual has been published yet.",
}


def _has_value(value: Any) -> bool:
    return value is not None and str(value).strip() != ""


def economic_actual_state(item: dict[str, Any]) -> tuple[str, str | None]:
    """``(actual_state, actual_note)`` for one economic-calendar row.

    ``released`` when an actual exists; ``unavailable`` when Awareness marks the row actual_unavailable
    (the actual is missing, not scheduled); ``past_no_actual`` when the release time has passed without
    an actual; otherwise ``awaiting``.
    """
    if _has_value(item.get("actual")) or item.get("actual_value") is not None:
        return "released", None
    if str(item.get("status") or "").strip().lower() == "actual_unavailable":
        return "unavailable", _ACTUAL_NOTES["unavailable"]
    if item.get("is_past") is True:
        return "past_no_actual", _ACTUAL_NOTES["past_no_actual"]
    return "awaiting", None


_MARKET_IMPLIED_KEYS = ("provider", "series", "event_ticker", "median", "expected", "unit", "close_time", "url", "as_of")


def market_implied_view(raw: Any) -> dict[str, Any] | None:
    """Awareness ``market_implied`` (a prediction-market read, e.g. Kalshi) with its provider and as_of kept."""
    if not isinstance(raw, dict) or not raw:
        return None
    return {key: raw.get(key) for key in _MARKET_IMPLIED_KEYS}


# ── Corporate-action split terms (Awareness v2) ──

_SPLIT_KINDS = frozenset({"forward", "reverse"})
# Forward factors are shown as a small integer pair (3-for-2) only when one fits within this tolerance.
_FACTOR_TOLERANCE = 0.01
_FACTOR_MAX_DENOMINATOR = 10


def _plain_number(value: float) -> str:
    return f"{value:.4f}".rstrip("0").rstrip(".")


def _decimal_factor(value: float) -> str:
    """``<value>-for-1`` with up to 4 decimals. A value that rounds to 1 keeps its digits (1.00001-for-1),
    so ``1-for-1`` only ever stands for an exact 1."""
    text = _plain_number(value)
    if text == "1" and value != 1.0:
        text = f"{value:.12g}"
    return f"{text}-for-1"


def _ratio_direction(fields: dict[str, Any], new_per_old: float | None) -> str | None:
    """``forward`` / ``reverse`` from the ratio itself: the pair when both parts exist, else the value. None at 1."""
    first = parse_float(fields.get("ratio_first"))
    second = parse_float(fields.get("ratio_second"))
    if first is not None and second is not None and first > 0 and second > 0:
        if first < second:
            return "reverse"
        if first > second:
            return "forward"
        return None
    if new_per_old is None or new_per_old == 1:
        return None
    return "forward" if new_per_old > 1 else "reverse"


def split_new_per_old(fields: dict[str, Any]) -> float | None:
    """New shares per old share: ``ratio_first / ratio_second`` for every provider.

    Awareness split rows carry ``ratio_first`` and ``ratio_second`` (Zacks ``"1.05:1"``, Nasdaq ``"1:40"``,
    KAP bonus issues ``1.5 : 1``). ``ratio_to`` / ``ratio_from`` are read only when the first pair is missing.
    Returns None when no usable pair exists: a value is never invented.
    """
    first = parse_float(fields.get("ratio_first"))
    second = parse_float(fields.get("ratio_second"))
    if first is not None and second is not None and first > 0 and second > 0:
        value = first / second
        if math.isfinite(value) and value > 0:
            return value
        return None  # the quotient over- or underflowed: no usable ratio
    to_units = parse_float(fields.get("ratio_to"))
    from_units = parse_float(fields.get("ratio_from"))
    if to_units and from_units and to_units > 0 and from_units > 0:
        value = to_units / from_units
        if math.isfinite(value) and value > 0:
            return value
    return None


def split_kind(fields: dict[str, Any], new_per_old: float | None) -> str | None:
    """``forward`` or ``reverse``. The ratio decides when it has a direction, so a contradicting ``kind`` loses.

    With both ratio_first and ratio_second: first < second is reverse, first > second is forward, equal is None.
    With only the fallback pair: the value decides (above 1 forward, below 1 reverse). Awareness's ``kind``
    is used only when the ratio has no direction (equal parts, exactly 1, or no usable ratio).
    """
    direction = _ratio_direction(fields, new_per_old)
    if direction is not None:
        return direction
    given = str(fields.get("kind") or "").strip().lower()
    return given if given in _SPLIT_KINDS else None


def _reverse_factor(value: float) -> str | None:
    """Reverse split (value below 1): ``1-for-N`` when 1/value is a whole N within 1 percent, else the
    smallest integer pair ``B-for-A`` (A up to 10) within 1 percent, else the decimal form."""
    try:
        inverse = 1.0 / value
    except OverflowError:
        return None
    if not math.isfinite(inverse):
        return None
    whole = round(inverse)
    if whole >= 2 and abs(whole - inverse) <= _FACTOR_TOLERANCE * inverse:
        return f"1-for-{whole}"
    for old in range(2, _FACTOR_MAX_DENOMINATOR + 1):
        new = round(value * old)
        if new >= 1 and new != old and abs(new / old - value) <= _FACTOR_TOLERANCE * value:
            return f"{new}-for-{old}"
    return _decimal_factor(value)


def _forward_factor(value: float) -> str:
    """Forward split (value above 1): the smallest integer pair ``A-for-B`` (B up to 10) within 1 percent,
    excluding 1-for-1, else the decimal form."""
    for old in range(1, _FACTOR_MAX_DENOMINATOR + 1):
        new = round(value * old)
        if new >= 1 and new != old and abs(new / old - value) <= _FACTOR_TOLERANCE * value:
            return f"{new}-for-{old}"
    return _decimal_factor(value)


def split_factor(kind: str | None, new_per_old: float | None) -> str | None:
    """Display text for a split factor, never the raw decimal. The value decides; a contradicting ``kind`` is ignored.

    exactly 1: ``1-for-1``.
    below 1 (reverse): ``1-for-N`` when 1/value is a whole N, e.g. 0.0526 -> ``1-for-19``; else the integer
    pair ``B-for-A`` (A up to 10), e.g. 0.7 -> ``7-for-10``; else the decimal, e.g. ``0.55-for-1``.
    above 1 (forward): the integer pair ``A-for-B`` (B up to 10), e.g. 1.5 -> ``3-for-2``, 2 -> ``2-for-1``;
    else the decimal, e.g. ``1.005-for-1``.
    A non-finite intermediate (1 / value overflows) gives None, never an exception.
    """
    del kind  # the ratio wins over Awareness's kind
    if new_per_old is None or not math.isfinite(new_per_old) or new_per_old <= 0:
        return None
    if new_per_old == 1:
        return "1-for-1"
    if new_per_old < 1:
        return _reverse_factor(new_per_old)
    return _forward_factor(new_per_old)


def split_terms(fields: dict[str, Any]) -> dict[str, Any]:
    """``{new_per_old, kind, factor}`` of one split row, all derived by the helpers above."""
    value = split_new_per_old(fields)
    kind = split_kind(fields, value)
    return {"new_per_old": value, "kind": kind, "factor": split_factor(kind, value)}


def row_provider(item: dict[str, Any]) -> str | None:
    """The provider of a calendar row: its first source's provider, when the row names one."""
    for source in item.get("sources") or []:
        if isinstance(source, dict) and str(source.get("provider") or "").strip():
            return str(source["provider"]).strip()
    return None
