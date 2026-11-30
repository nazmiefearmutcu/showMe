"""Full-universe snapshot of the keyless Polymarket Gamma market feed.

Gamma exposes no count endpoint, so an exact total and a sort over every market
need a full pass over the feed. POLY never runs that pass inside a request:

- A request reads the last completed snapshot for its (active, closed) flags, or
  gets ``None`` while the first pass runs in the background. The caller then
  shows its scan window and says so.
- A snapshot is refreshed in the background once it is older than
  ``UNIVERSE_TTL_S``. The last good snapshot stays served while a refresh runs,
  and after a failed refresh (marked ``stale`` with the error).
- A pass that reaches ``MAX_PAGES`` windows before the feed ends is marked
  ``complete=False``. The total then stays a labelled lower bound.

Snapshots live in process memory. Nothing here is fabricated: a failed pass
never replaces the previous rows, and rows are never invented.
"""

from __future__ import annotations

import asyncio
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Awaitable, Callable

UNIVERSE_TTL_S = 900.0   # refresh cadence: 15 minutes, never per poll
RETRY_S = 60.0           # back-off after a failed pass before the next attempt
PAGE_SIZE = 100          # Gamma's largest page
MAX_PAGES = 100          # 10,000 markets at most; a capped pass is a lower bound
PAGE_GAP_S = 0.6         # the keyless adapter allows about two requests per second
MAX_CONCURRENT_PASSES = 1  # one pass at a time: every tag key shares the same keyless rate budget

PageFetch = Callable[[int], Awaitable[list[dict[str, Any]]]]


@dataclass(frozen=True)
class Snapshot:
    rows: list[dict[str, Any]]
    as_of: str       # UTC ISO time when the last completed pass finished
    complete: bool   # the feed ended before MAX_PAGES windows
    pages: int
    finished_mono: float


@dataclass
class _Entry:
    snapshot: Snapshot | None = None
    task: asyncio.Task | None = None
    next_due_mono: float = 0.0
    last_error: str | None = None
    last_error_at: str | None = None


_entries: dict[tuple[bool | None, bool | None, int | None], _Entry] = {}
_pass_gate: asyncio.Semaphore | None = None


def _gate() -> asyncio.Semaphore:
    """Global limit on concurrent passes (created lazily on the running loop)."""
    global _pass_gate
    if _pass_gate is None:
        _pass_gate = asyncio.Semaphore(MAX_CONCURRENT_PASSES)
    return _pass_gate


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def reset() -> None:
    """Forget every snapshot and pending pass (tests and process reset)."""
    global _pass_gate
    for entry in _entries.values():
        if entry.task is not None and not entry.task.done():
            entry.task.cancel()
    _entries.clear()
    _pass_gate = None


async def scan_universe(
    page_fetch: PageFetch,
    *,
    max_pages: int | None = None,
    gap_s: float | None = None,
) -> tuple[list[dict[str, Any]], bool, int]:
    """Read the feed window by window. Returns (rows, complete, pages).

    ``page_fetch(offset)`` returns one window of Gamma market rows. Only an empty
    window proves the feed has ended: a short window can come from de-duplication
    inside the adapter (or a provider returning fewer rows), and treating it as the
    end would present a truncated universe as complete. Rows are de-duplicated by
    id, then slug, then question, so a market repeated across windows is counted once.
    """
    cap = MAX_PAGES if max_pages is None else max_pages
    gap = PAGE_GAP_S if gap_s is None else gap_s
    rows: list[dict[str, Any]] = []
    seen: set[str] = set()
    offset = 0
    pages = 0
    complete = False
    for _ in range(cap):
        window = await page_fetch(offset)
        pages += 1
        if not window:
            complete = True
            break
        for row in window:
            if not isinstance(row, dict):
                continue
            key = str(row.get("id") or row.get("slug") or row.get("question"))
            if key in seen:
                continue
            seen.add(key)
            rows.append(row)
        offset += len(window)
        if gap > 0:
            await asyncio.sleep(gap)
    return rows, complete, pages


async def _run_pass(entry: _Entry, page_fetch: PageFetch, retry_s: float, ttl_s: float) -> None:
    async with _gate():  # queued passes wait here and report "scanning" until they start
        try:
            rows, complete, pages = await scan_universe(page_fetch)
        except Exception as e:  # noqa: BLE001 - a failed pass keeps the previous snapshot
            entry.last_error = str(e) or type(e).__name__
            entry.last_error_at = _now_iso()
            entry.next_due_mono = time.monotonic() + retry_s
            return
        entry.snapshot = Snapshot(rows=rows, as_of=_now_iso(), complete=complete, pages=pages,
                                  finished_mono=time.monotonic())
        entry.last_error = None
        entry.last_error_at = None
        entry.next_due_mono = time.monotonic() + ttl_s


def request_universe(
    active: bool | None,
    closed: bool | None,
    page_fetch: PageFetch,
    *,
    tag_id: int | None = None,
    ttl_s: float | None = None,
    retry_s: float | None = None,
) -> tuple[Snapshot | None, dict[str, Any]]:
    """Return (snapshot or None, state) and start a background pass when one is due.

    One snapshot exists per (active, closed, tag) flag set, so a tag filter gets
    its own full pass instead of reusing the untagged feed.

    Must be called from a running event loop (the handler is async). The state
    dict is safe to publish: it names the snapshot's as-of time, its completeness
    and any error, and never carries a value that was not read from Gamma.
    """
    ttl = UNIVERSE_TTL_S if ttl_s is None else ttl_s
    retry = RETRY_S if retry_s is None else retry_s
    key = (active, closed, tag_id)
    entry = _entries.setdefault(key, _Entry())
    running = entry.task is not None and not entry.task.done()
    if not running and time.monotonic() >= entry.next_due_mono:
        entry.task = asyncio.get_running_loop().create_task(
            _run_pass(entry, page_fetch, retry, ttl),
        )
        running = True
    snap = entry.snapshot
    if snap is None:
        state = "failed" if (entry.last_error and not running) else "scanning"
    elif running:
        state = "refreshing"
    elif entry.last_error:
        state = "stale"
    else:
        state = "ready"
    info: dict[str, Any] = {
        "state": state,
        "as_of": snap.as_of if snap else None,
        "complete": bool(snap.complete) if snap else False,
        "pages": snap.pages if snap else 0,
        "rows": len(snap.rows) if snap else 0,
        "error": entry.last_error,
        "error_at": entry.last_error_at,
        "ttl_s": ttl,
        "page_size": PAGE_SIZE,
        "max_pages": MAX_PAGES,
    }
    return snap, info


async def wait_for_passes(timeout: float = 30.0) -> None:
    """Wait for every pending pass to finish (tests and diagnostics only)."""
    tasks = [e.task for e in _entries.values() if e.task is not None and not e.task.done()]
    if tasks:
        await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), timeout=timeout)
