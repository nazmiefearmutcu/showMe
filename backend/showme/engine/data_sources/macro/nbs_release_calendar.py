"""NBS release dates for China macro reports, read from the National Bureau of Statistics release list.

stats.gov.cn publishes every statistical release with its publication date in a paged list
(``/sj/zxfb/index.html``, then ``index_1.html`` onward, newest first, 15 items a page). The
CPI, PPI, PMI and quarterly GDP releases are matched by their titles, for example
"2026年10月份居民消费价格同比上涨0.7%" dated 2026-11-09. The list needs no key.

Honesty rules this module keeps:
* a (series, month) pair is dated only when a title names it; nothing is estimated from a
  calendar rule;
* the earliest matching list date is kept (a later correction title does not move the
  first release);
* a page that cannot be read is a named gap; the result states how many list pages were read
  out of how many, and the oldest date that the read pages cover.
"""

from __future__ import annotations

import asyncio
import re
from datetime import UTC, datetime
from typing import Any

import httpx

from showme.engine.data_sources.macro import govdata_adapter as gd

SOURCE_LABEL = "National Bureau of Statistics release list (stats.gov.cn/sj/zxfb, keyless)"
SOURCE_KEY = "nbs_release_list"
LIST_BASE = "https://www.stats.gov.cn/sj/zxfb/"
USER_AGENT = "showme-terminal/1.0"
PAGE_TTL_S = 6 * 3600
PAGE_TIMEOUT_S = 5.0
# The list is about 67 pages (about 1000 releases, back to late 2021). The cap bounds a page
# count the site might report wrongly; the budget keeps the call inside the function limit.
MAX_PAGES = 80
CONCURRENCY = 12
BUDGET_S = 7.0

_ITEM_RE = re.compile(r"<li[^>]*>(.*?)</li>", re.S)
_TITLE_RE = re.compile(r"title='([^']*)'")
_DATE_RE = re.compile(r"<span>\s*(\d{4}-\d{2}-\d{2})\s*</span>")
_PAGER_RE = re.compile(r"createPageHTML\((\d+),\s*\d+")

_MONTHLY = {
    "cpi": re.compile(r"(\d{4})年(\d{1,2})月份?居民消费价格"),
    "ppi": re.compile(r"(\d{4})年(\d{1,2})月份?工业生产者出厂价格"),
    "pmi": re.compile(r"(\d{4})年(\d{1,2})月份?中国采购经理指数"),
}
_GDP = re.compile(r"(\d{4})年([^\s]*?)国内生产总值")
_QUARTER_END_WORDS = (
    ("一季度", 3),
    ("上半年", 6),
    ("二季度", 6),
    ("三季度", 9),
    ("全年", 12),
    ("四季度", 12),
)


def page_url(index: int) -> str:
    """The list page URL: page 0 is ``index.html``, page n is ``index_n.html``."""
    return f"{LIST_BASE}index.html" if index == 0 else f"{LIST_BASE}index_{index}.html"


def parse_list_page(html: str) -> dict[str, Any]:
    """Items ``{date, title}`` on one list page, and the page count the pager states (or None)."""
    items: list[dict[str, str]] = []
    for block in _ITEM_RE.findall(html or ""):
        title = _TITLE_RE.search(block)
        date = _DATE_RE.search(block)
        if title is None or date is None:
            continue
        items.append({"date": date.group(1), "title": title.group(1).strip()})
    pager = _PAGER_RE.search(html or "")
    return {"items": items, "pages": int(pager.group(1)) if pager else None}


def classify_title(title: str) -> tuple[str, int, int] | None:
    """``(group, year, month)`` for a CPI, PPI, PMI or quarterly GDP release title, else None.

    ``group`` is ``cpi``, ``ppi``, ``pmi`` or ``gdp``. A GDP quarter maps to its last month
    (Q1 to 3, H1 to 6, Q3 to 9, full year to 12), which is how the GDP rows are keyed.
    """
    for group, pattern in _MONTHLY.items():
        match = pattern.search(title)
        if match:
            year, month = int(match.group(1)), int(match.group(2))
            if 1 <= month <= 12:
                return group, year, month
            return None
    match = _GDP.search(title)
    if match:
        words = match.group(2)
        for word, month in _QUARTER_END_WORDS:
            if word in words:
                return "gdp", int(match.group(1)), month
    return None


def build_index(items: list[dict[str, str]]) -> dict[tuple[str, int, int], str]:
    """Earliest release date per (group, year, month) across the list items."""
    index: dict[tuple[str, int, int], str] = {}
    for item in items:
        key = classify_title(item["title"])
        if key is None:
            continue
        current = index.get(key)
        if current is None or item["date"] < current:
            index[key] = item["date"]
    return index


def _client() -> httpx.AsyncClient:
    """One client per list read, so the pages share keep-alive connections."""
    return httpx.AsyncClient(timeout=PAGE_TIMEOUT_S, headers={"User-Agent": USER_AGENT}, follow_redirects=True)


async def _get_page(index: int, client: httpx.AsyncClient) -> tuple[str | None, str | None]:
    """GET one list page. Returns (html, error). Errors never carry the URL."""
    try:
        response = await client.get(page_url(index))
    except httpx.HTTPError as exc:
        return None, f"unreachable ({type(exc).__name__})"
    if response.status_code != 200:
        return None, f"HTTP {response.status_code}"
    return response.content.decode("utf-8", errors="replace"), None


async def _read_page(index: int, client: httpx.AsyncClient) -> tuple[dict[str, Any] | None, str | None, bool]:
    """Parsed page ``index``: (page or None, error or None, from_cache). Cached per page for a few hours."""
    key = {"nbs_release_page": index}
    cached = gd.cache_get(key, PAGE_TTL_S)
    if isinstance(cached, dict) and isinstance(cached.get("items"), list):
        return cached, None, True
    html, error = await _get_page(index, client)
    if html is None:
        return None, error or "no answer", False
    page = parse_list_page(html)
    if not page["items"]:
        return None, "the page had no release items", False
    gd.cache_put(key, page)
    return page, None, False


async def fetch_release_index() -> dict[str, Any]:
    """The release-date index from the NBS list, with the coverage it actually read.

    Returns ``status`` (``ok``, ``partial`` or ``unavailable``), ``reason``, the ``index``
    keyed ``"group|year|month"``, ``pages_read`` out of ``pages_total``, ``as_of`` (newest
    list date read), ``covers_from`` (oldest list date read) and ``from_cache``.
    """
    fetched_at = datetime.now(UTC).isoformat()
    async with _client() as client:
        first, first_error, first_cached = await _read_page(0, client)
        if first is None:
            return _result("unavailable", f"NBS release list did not answer ({first_error}).", {}, 0, 0,
                           fetched_at, None, None, False)
        total = min(first["pages"] or 1, MAX_PAGES)
        pages: dict[int, dict[str, Any]] = {0: first}
        errors: list[str] = []
        from_cache = first_cached
        tasks: dict[asyncio.Task[Any], int] = {}
        gate = asyncio.Semaphore(CONCURRENCY)

        async def guarded(index: int) -> tuple[dict[str, Any] | None, str | None, bool]:
            async with gate:
                return await _read_page(index, client)

        for index in range(1, total):
            tasks[asyncio.ensure_future(guarded(index))] = index
        if tasks:
            done, pending = await asyncio.wait(tasks, timeout=BUDGET_S)
            for task in pending:
                task.cancel()
            for task in done:
                index = tasks[task]
                try:
                    page, error, cached = task.result()
                except Exception as exc:  # noqa: BLE001 - one failed page is a named gap
                    errors.append(f"page {index}: {type(exc).__name__}")
                    continue
                if page is None:
                    errors.append(f"page {index}: {error}")
                    continue
                pages[index] = page
                from_cache = from_cache and cached
            if pending:
                errors.append(f"{len(pending)} page(s) not read within {BUDGET_S:g} s")
    items = [item for page in pages.values() for item in page["items"]]
    dates = sorted(item["date"] for item in items)
    index_map = build_index(items)
    complete = len(pages) == total and not errors
    reason = None
    if not complete:
        reason = f"read {len(pages)} of {total} NBS list pages" + (f": {'; '.join(errors[:3])}" if errors else "")
    return _result(
        "ok" if complete else "partial",
        reason,
        index_map,
        len(pages),
        total,
        fetched_at,
        dates[-1] if dates else None,
        dates[0] if dates else None,
        from_cache,
    )


def _result(
    status: str,
    reason: str | None,
    index_map: dict[tuple[str, int, int], str],
    pages_read: int,
    pages_total: int,
    fetched_at: str,
    as_of: str | None,
    covers_from: str | None,
    from_cache: bool,
) -> dict[str, Any]:
    return {
        "status": status,
        "reason": reason,
        "source": SOURCE_LABEL,
        "source_key": SOURCE_KEY,
        "index": {f"{group}|{year}|{month:02d}": date for (group, year, month), date in index_map.items()},
        "pages_read": pages_read,
        "pages_total": pages_total,
        "as_of": as_of,
        "covers_from": covers_from,
        "fetched_at": fetched_at,
        "from_cache": from_cache,
    }


def release_date_for(index: dict[str, str], group: str, year: int, month: int) -> str | None:
    """The NBS release date for one report month, or None when the list does not name it."""
    return index.get(f"{group}|{year}|{month:02d}")


__all__ = [
    "SOURCE_KEY",
    "SOURCE_LABEL",
    "build_index",
    "classify_title",
    "fetch_release_index",
    "parse_list_page",
    "release_date_for",
]
