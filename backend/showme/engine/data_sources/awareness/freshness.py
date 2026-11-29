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

The news language models (``meta.nlp`` of ``/status``: the news pipeline, FinBERT sentiment and the learned
relevance models) ride on the ``news`` row as ``nlp``. A degraded block (sentiment from the lexicon fallback, a
failed pipeline or failed learned models) adds Awareness's own reason messages to the warnings; it does not make
the news itself stale. An Awareness without the block reports ``nlp: None``, never a guessed state.
"""

from __future__ import annotations

import asyncio
import threading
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

# Datasets whose rows are scored by the news language models: their freshness row carries ``nlp``.
NLP_DATASETS = frozenset({NEWS})


def _text_or_none(value: Any) -> str | None:
    text = str(value).strip() if value is not None else ""
    return text or None


def _implied_reasons(pipeline: str | None, pipeline_error: str | None, sentiment: dict[str, Any], learned: dict[str, Any]) -> list[dict[str, str]]:
    """Reasons for a failure the block states in its fields but not in ``reasons`` (a malformed or older payload).

    Same codes and wording as Awareness, built from the fields themselves, so a failed pipeline, a lexicon fallback
    or failed learned models is never shown as healthy.
    """
    out: list[dict[str, str]] = []
    if pipeline == "unavailable":
        out.append({"code": "pipeline_unavailable", "message": f"news pipeline unavailable: {pipeline_error or 'no reason given'}"})
    if sentiment.get("fallback"):
        reason = sentiment.get("fallback_reason") or "no reason given"
        out.append({"code": "sentiment_fallback", "message": f"sentiment from lexicon fallback: FinBERT not loaded ({reason})"})
    if learned.get("state") == "unavailable":
        out.append({"code": "learned_unavailable", "message": f"learned relevance models unavailable: {learned.get('error') or 'no reason given'}"})
    return out


def normalise_nlp(raw: Any) -> dict[str, Any] | None:
    """Awareness ``meta.nlp`` as a fixed-shape dict, or ``None`` when Awareness does not report it.

    State words are kept as Awareness reported them. Each reason keeps Awareness's ``code`` (for logic) and
    ``message`` (for display). ``degraded`` is true when Awareness says so or lists a reason; a failure stated only
    in the fields (pipeline ``unavailable``, a sentiment fallback, learned models ``unavailable``) with no listed
    reason gets the matching reason, so it is never shown as healthy. A malformed block never raises.
    """
    if not isinstance(raw, dict):
        return None
    sentiment_raw = raw.get("sentiment") if isinstance(raw.get("sentiment"), dict) else {}
    learned_raw = raw.get("learned") if isinstance(raw.get("learned"), dict) else {}
    reasons_raw = raw.get("reasons") if isinstance(raw.get("reasons"), list) else []
    reasons: list[dict[str, str]] = []
    for item in reasons_raw:
        if not isinstance(item, dict):
            continue
        code = _text_or_none(item.get("code")) or "unknown"
        message = _text_or_none(item.get("message")) or code.replace("_", " ")
        reasons.append({"code": code, "message": message})
    pipeline = _text_or_none(raw.get("pipeline"))
    pipeline_error = _text_or_none(raw.get("pipeline_error"))
    sentiment = {
        "requested": _text_or_none(sentiment_raw.get("requested")),
        "active": _text_or_none(sentiment_raw.get("active")),
        "fallback": sentiment_raw.get("fallback") is True,
        "fallback_reason": _text_or_none(sentiment_raw.get("fallback_reason")),
    }
    learned = {
        "state": _text_or_none(learned_raw.get("state")),
        "model": _text_or_none(learned_raw.get("model")),
        "embed_model": _text_or_none(learned_raw.get("embed_model")),
        "error": _text_or_none(learned_raw.get("error")),
    }
    if not reasons:
        reasons = _implied_reasons(pipeline, pipeline_error, sentiment, learned)
    return {
        "pipeline": pipeline,
        "pipeline_error": pipeline_error,
        "sentiment": sentiment,
        "learned": learned,
        "degraded": raw.get("degraded") is True or bool(reasons),
        "reasons": reasons,
    }


def nlp_warnings(nlp: Any) -> list[str]:
    """Awareness's reason messages for a degraded ``nlp`` block (none when healthy, starting or absent)."""
    if not isinstance(nlp, dict) or not nlp.get("degraded"):
        return []
    messages = [str(r.get("message")) for r in nlp.get("reasons") or [] if isinstance(r, dict) and r.get("message")]
    return messages or ["awareness reports its news language models as degraded"]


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
    nlp: dict[str, Any] | None = None  # normalised meta.nlp; None when Awareness does not report it

    def fresh_enough(self, now_mono: float) -> bool:
        ttl = STATUS_TTL_S if self.rows is not None else FAILURE_TTL_S
        return now_mono - self.fetched_mono < ttl


_CACHE: "weakref.WeakKeyDictionary[AwarenessClient, StatusSnapshot]" = weakref.WeakKeyDictionary()
# One refresh lock per (client, event loop): the shared client is used from the function worker loop and the server
# loop, and an asyncio.Lock is bound to one loop. The per-loop locks live as long as their client (a contended lock
# references its loop; the app has one client and two long-lived loops). Two loops may each refresh once; the cache
# is shared.
_LOCKS: "weakref.WeakKeyDictionary[AwarenessClient, dict[asyncio.AbstractEventLoop, asyncio.Lock]]" = (
    weakref.WeakKeyDictionary()
)
_LOCKS_GUARD = threading.Lock()


def _status_lock(client: AwarenessClient) -> asyncio.Lock:
    loop = asyncio.get_running_loop()
    with _LOCKS_GUARD:
        per_loop = _LOCKS.get(client)
        if per_loop is None:
            per_loop = {}
            _LOCKS[client] = per_loop
        lock = per_loop.get(loop)
        if lock is None:
            lock = asyncio.Lock()
            per_loop[loop] = lock
    return lock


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
    async with _status_lock(client):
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
            meta = response.meta if isinstance(response.meta, dict) else {}
            cooling = meta.get("cooling_hosts")
            snapshot = StatusSnapshot(
                fetched_mono=_monotonic(),
                rows=rows,
                reason=None,
                generated_at=response.generated_at,
                cooling_hosts=dict(cooling) if isinstance(cooling, dict) else {},
                notes=list(response.notes),
                nlp=normalise_nlp(meta.get("nlp")),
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
            item = _unknown(dataset, snapshot.reason or "awareness /status is unavailable", None)
        else:
            row = next((r for r in snapshot.rows if r.get("dataset") == dataset), None)
            if row is None:
                item = _unknown(dataset, "awareness does not report this dataset", snapshot.generated_at)
            else:
                item = _row_for(dataset, row, snapshot.generated_at, clock)
        if dataset in NLP_DATASETS:
            item["nlp"] = snapshot.nlp
        out.append(item)
    return out


def freshness_verdict(rows: Iterable[dict[str, Any]]) -> dict[str, Any]:
    """The one liveness rule every Awareness-backed function applies to its dataset rows.

    An answer is live only when every requested dataset is ``fresh``. ``stale``/``down`` are listed as stale datasets;
    ``empty``/``unknown`` are listed as unverified datasets. Neither may be presented as current. A degraded ``nlp``
    block on a row adds its reason messages to the warnings without changing liveness.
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
    for r in items:
        for message in nlp_warnings(r.get("nlp")):
            if message not in warnings:
                warnings.append(message)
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
            "nlp": None,
        }
    names = [str(r.get("dataset")) for r in snapshot.rows if r.get("dataset")]
    return {
        "ok": True,
        "reason": None,
        "datasets": freshness_rows(snapshot, names),
        "cooling_hosts": snapshot.cooling_hosts,
        "generated_at": snapshot.generated_at,
        "notes": snapshot.notes,
        "nlp": snapshot.nlp,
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
