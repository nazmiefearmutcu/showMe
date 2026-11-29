"""Per-dataset freshness from Awareness ``GET /status``.

Awareness reports, for each dataset (news, econ calendar, corporate calendar,
sentiment market/positioning/social), when its newest row was published and how
fresh that is against ``fresh_within_minutes``. Provider health alone is not enough:
a news dataset can be stale while every feed reports ``ok``. Functions attach the
rows they depend on as ``data.dataset_freshness`` so the pane can show a stale
dataset as stale.

Honesty rules:

* Nothing is invented. A dataset Awareness did not report, or a ``/status`` call that
  failed, is ``status: "unknown"`` with the reason.
* ``age_minutes`` is recomputed against the clock at read time, so a cached answer
  never presents an old reading as current. A dataset Awareness called ``fresh`` whose
  newest row is now older than its window is reported ``stale``.
* One shared cache per client (``STATUS_TTL_S``) so functions do not call ``/status``
  on every request; failures are cached for a shorter ``FAILURE_TTL_S``.
"""

from __future__ import annotations

import asyncio
import time
import weakref
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Iterable

from showme.engine.core.base_function import FunctionResult
from showme.engine.data_sources.awareness.client import AwarenessClient, AwarenessUnavailable

STATUS_PATH = "/status"
SOURCE = "awareness:/status"
STATUS_TTL_S = 60.0
FAILURE_TTL_S = 15.0
KNOWN_STATUSES = frozenset({"fresh", "stale", "down", "empty"})
# Statuses that make an answer non-live. stale/down: the data is old or missing. empty/unknown: freshness cannot be
# shown, which must not be presented as current either.
STALE_DATASET_STATUSES = frozenset({"stale", "down"})
UNVERIFIED_DATASET_STATUSES = frozenset({"empty", "unknown"})
_REASONS = {
    "stale": "awareness reports the dataset as stale",
    "down": "awareness reports the dataset as down",
    "empty": "awareness reports the dataset as empty",
    "unknown": "awareness reported an unknown freshness status",
}

# Dataset keys as Awareness names them in ``/status``.
NEWS = "news"
ECON = "econ"
CORP = "corp"
SENTIMENT_MARKET = "sentiment.market"
SENTIMENT_POSITIONING = "sentiment.positioning"
SENTIMENT_SOCIAL = "sentiment.social"


def _monotonic() -> float:
    return time.monotonic()


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


@dataclass
class StatusSnapshot:
    fetched_mono: float
    rows: list[dict[str, Any]] | None  # None when /status could not be read
    reason: str | None
    generated_at: str | None = None
    cooling_hosts: dict[str, Any] = field(default_factory=dict)
    notes: list[str] = field(default_factory=list)

    def fresh_enough(self, now_mono: float) -> bool:
        ttl = STATUS_TTL_S if self.rows is not None else FAILURE_TTL_S
        return now_mono - self.fetched_mono < ttl


_CACHE: "weakref.WeakKeyDictionary[AwarenessClient, StatusSnapshot]" = weakref.WeakKeyDictionary()
_LOCKS: "weakref.WeakKeyDictionary[AwarenessClient, asyncio.Lock]" = weakref.WeakKeyDictionary()


def _parse_utc(value: Any) -> datetime | None:
    text = str(value or "").strip()
    if not text:
        return None
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed


async def load_status(client: AwarenessClient) -> StatusSnapshot:
    """The cached ``/status`` snapshot for this client, refreshed when stale."""
    cached = _CACHE.get(client)
    if cached is not None and cached.fresh_enough(_monotonic()):
        return cached
    lock = _LOCKS.get(client)
    if lock is None:
        lock = asyncio.Lock()
        _LOCKS[client] = lock
    async with lock:
        cached = _CACHE.get(client)
        if cached is not None and cached.fresh_enough(_monotonic()):
            return cached
        try:
            response = await client.get(STATUS_PATH)
        except AwarenessUnavailable as exc:
            snapshot = StatusSnapshot(fetched_mono=_monotonic(), rows=None, reason=exc.reason)
        except Exception as exc:  # noqa: BLE001 - freshness is ancillary: it must never sink the answer it annotates
            snapshot = StatusSnapshot(
                fetched_mono=_monotonic(),
                rows=None,
                reason=f"awareness /status failed: {type(exc).__name__}",
            )
        else:
            rows = [row for row in (response.data or []) if isinstance(row, dict)]
            cooling = response.meta.get("cooling_hosts") if isinstance(response.meta, dict) else None
            snapshot = StatusSnapshot(
                fetched_mono=_monotonic(),
                rows=rows,
                reason=None,
                generated_at=response.generated_at,
                cooling_hosts=dict(cooling) if isinstance(cooling, dict) else {},
                notes=list(response.notes),
            )
        _CACHE[client] = snapshot
        return snapshot


def _providers(row: dict[str, Any]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for item in row.get("providers") or []:
        if isinstance(item, dict):
            out.append(
                {
                    "provider": item.get("provider"),
                    "status": item.get("status"),
                    "last_ok_at": item.get("last_ok_at"),
                    "last_error": item.get("last_error"),
                    "items_last_ok": item.get("items_last_ok"),
                }
            )
    return out


def _unknown(dataset: str, reason: str, as_of: str | None) -> dict[str, Any]:
    return {
        "dataset": dataset,
        "status": "unknown",
        "status_reported": None,
        "reason": reason,
        "description": None,
        "newest_at": None,
        "age_minutes": None,
        "fresh_within_minutes": None,
        "providers": [],
        "as_of": as_of,
        "source": SOURCE,
        "live": False,
    }


def _row_for(dataset: str, row: dict[str, Any], as_of: str | None, now: datetime) -> dict[str, Any]:
    reported = str(row.get("status") or "").strip().lower()
    status = reported if reported in KNOWN_STATUSES else "unknown"
    newest = _parse_utc(row.get("newest_at"))
    window = row.get("fresh_within_minutes")
    window_min = float(window) if isinstance(window, (int, float)) and not isinstance(window, bool) else None
    age: float | None = None
    if newest is not None:
        age = round(max(0.0, (now - newest).total_seconds() / 60.0), 1)
    reason: str | None = _REASONS.get(status)
    # Awareness's own stale/down/empty verdict is authoritative and is never overridden to fresh. The only
    # recomputation is fresh -> stale: a dataset Awareness called fresh whose newest row has since aged past its own
    # window, judged against the clock now rather than the clock of the cached /status call.
    if status == "fresh" and age is not None and window_min is not None and age > window_min:
        status = "stale"
        reason = f"newest row is {age:g} min old, outside the {window_min:g} min window"
    return {
        "dataset": dataset,
        "status": status,
        "status_reported": reported or None,
        "reason": reason,
        "description": row.get("description"),
        "newest_at": row.get("newest_at"),
        "age_minutes": age,
        "fresh_within_minutes": window_min,
        "providers": _providers(row),
        "as_of": as_of,
        "source": SOURCE,
        "live": status == "fresh",
    }


def freshness_rows(
    snapshot: StatusSnapshot,
    datasets: Iterable[str],
    *,
    now: datetime | None = None,
) -> list[dict[str, Any]]:
    """One freshness row per requested dataset, in the requested order."""
    clock = now or _utcnow()
    out: list[dict[str, Any]] = []
    for dataset in datasets:
        if snapshot.rows is None:
            out.append(_unknown(dataset, snapshot.reason or "awareness /status is unavailable", None))
            continue
        row = next((r for r in snapshot.rows if r.get("dataset") == dataset), None)
        if row is None:
            out.append(_unknown(dataset, "awareness does not report this dataset", snapshot.generated_at))
            continue
        out.append(_row_for(dataset, row, snapshot.generated_at, clock))
    return out


def freshness_verdict(rows: Iterable[dict[str, Any]]) -> dict[str, Any]:
    """The one liveness rule every Awareness-backed function applies to its dataset rows.

    An answer is live only when every requested dataset is ``fresh``. ``stale``/``down`` are listed as stale datasets;
    ``empty``/``unknown`` are listed as unverified datasets. Neither may be presented as current.
    """
    items = list(rows)
    stale = [r["dataset"] for r in items if r.get("status") in STALE_DATASET_STATUSES]
    unverified = [r["dataset"] for r in items if r.get("status") in UNVERIFIED_DATASET_STATUSES]
    warnings: list[str] = []
    for r in items:
        if r.get("status") == "fresh":
            continue
        text = f"dataset {r.get('dataset')} is {r.get('status')}"
        if r.get("reason"):
            text += f": {r['reason']}"
        warnings.append(text)
    return {
        "live": not stale and not unverified,
        "stale_datasets": stale,
        "unverified_datasets": unverified,
        "warnings": warnings,
    }


def apply_freshness(metadata: dict[str, Any], rows: Iterable[dict[str, Any]]) -> list[str]:
    """Fold a freshness verdict into a result's ``metadata`` in place and return the warnings to add.

    A non-live verdict forces ``live: False`` and turns a live ``data_mode`` into ``cached_snapshot``. Other modes
    (for example ``provider_unavailable``) are left as they are.
    """
    verdict = freshness_verdict(rows)
    metadata["stale_datasets"] = verdict["stale_datasets"]
    metadata["unverified_datasets"] = verdict["unverified_datasets"]
    if not verdict["live"]:
        metadata["live"] = False
        mode = str(metadata.get("data_mode") or "")
        if not mode or mode.startswith("live"):
            metadata["data_mode"] = "cached_snapshot"
    return verdict["warnings"]


async def dataset_freshness(client: AwarenessClient, datasets: Iterable[str]) -> list[dict[str, Any]]:
    """``data.dataset_freshness`` for the named datasets, from the shared cached ``/status``."""
    names = list(dict.fromkeys(datasets))
    snapshot = await load_status(client)
    return freshness_rows(snapshot, names)


async def status_overview(client: AwarenessClient) -> dict[str, Any]:
    """Every dataset Awareness reports, plus ``cooling_hosts``, for the status route."""
    snapshot = await load_status(client)
    if snapshot.rows is None:
        return {
            "ok": False,
            "reason": snapshot.reason or "awareness /status is unavailable",
            "datasets": [],
            "cooling_hosts": {},
            "generated_at": None,
            "notes": [],
        }
    names = [str(r.get("dataset")) for r in snapshot.rows if r.get("dataset")]
    return {
        "ok": True,
        "reason": None,
        "datasets": freshness_rows(snapshot, names),
        "cooling_hosts": snapshot.cooling_hosts,
        "generated_at": snapshot.generated_at,
        "notes": snapshot.notes,
    }


def with_dataset_freshness(result: FunctionResult) -> FunctionResult:
    """Fold ``data.dataset_freshness`` into a built result: its metadata verdict and its warnings.

    Used by the calendar functions, so a stale, empty or unreadable dataset is visible in ``metadata`` and
    ``warnings`` and not only in ``data``. A result without freshness rows is returned unchanged.
    """
    rows = result.data.get("dataset_freshness") if isinstance(result.data, dict) else None
    if not isinstance(rows, list):
        return result
    result.warnings = [*result.warnings, *apply_freshness(result.metadata, rows)]
    return result
