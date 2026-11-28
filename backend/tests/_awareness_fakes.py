"""Shared fakes for the Awareness ``/filings`` route used by the SEC-backed functions.

Functions read filings through ``aw_get``; tests patch that seam with
``aw_filings_stub`` so no network is used and the rows match the envelope shape.
"""

from __future__ import annotations

from typing import Any


class FakeAwResponse:
    def __init__(self, data: list[Any], degraded: list[str] | None = None) -> None:
        self.data = data
        self.providers: list[dict[str, Any]] = [
            {"provider": name, "status": "down", "last_ok_at": None, "last_error": "timeout"}
            for name in (degraded or [])
        ]
        self.notes: list[str] = []
        self.meta: dict[str, Any] = {"providers": self.providers}
        self.stale_providers: list[str] = list(degraded or [])
        self.generated_at = None


def filing_event(
    form: str,
    date: str,
    accession: str,
    url: str,
    *,
    items: list[dict[str, str]] | None = None,
    provider: str = "sec.submissions",
    company: str | None = None,
) -> dict[str, Any]:
    """One Awareness corp filing event, shaped like ``/v1/markets/filings`` rows.

    ``company`` is placed at the item's top level, as the Awareness routes serve it.
    """
    event: dict[str, Any] = {
        "date": date,
        "datetime_utc": None,
        "fields": {"form": form, "accession": accession, "url": url, "items": items or []},
        "sources": [{"provider": provider, "url": url}],
    }
    if company is not None:
        event["company"] = company
    return event


def aw_filings_stub(
    events: list[dict[str, Any]] | None = None,
    *,
    reason: str | None = None,
    calls: list | None = None,
    degraded: list[str] | None = None,
):
    """Replacement for ``aw_get``: returns ``events`` or ``(None, reason)``; records (path, params).

    ``degraded`` names providers Awareness reports as down on the answered response.
    """

    async def _aw_get(fn: Any, path: str, params: dict[str, Any] | None = None):  # noqa: ARG001
        if calls is not None:
            calls.append((path, dict(params or {})))
        if reason is not None:
            return None, reason
        return FakeAwResponse(list(events or []), degraded=degraded), None

    return _aw_get


def filings_from_recent(recent: dict[str, Any], *, cik: int = 320193) -> list[dict[str, Any]]:
    """Convert an EDGAR ``filings.recent`` column dict into Awareness filing events.

    Lets SEC-shaped test data drive the Awareness path. Items become ``{code, label}`` dicts.
    """
    forms = recent.get("form") or []
    dates = recent.get("filingDate") or []
    accessions = recent.get("accessionNumber") or []
    docs = recent.get("primaryDocument") or []
    reports = recent.get("reportDate") or []
    items = recent.get("items") or []
    events: list[dict[str, Any]] = []
    for i in range(min(len(forms), len(dates), len(accessions))):
        accession = str(accessions[i])
        acc_nodash = accession.replace("-", "")
        doc = docs[i] if i < len(docs) else ""
        url = (
            f"https://www.sec.gov/Archives/edgar/data/{cik}/{acc_nodash}/{doc}"
            if doc
            else f"https://www.sec.gov/Archives/edgar/data/{cik}/{acc_nodash}/{accession}-index.htm"
        )
        codes = [c for c in str(items[i] if i < len(items) else "").split(",") if c]
        event = filing_event(
            forms[i],
            dates[i],
            accession,
            url,
            items=[{"code": c, "label": c} for c in codes],
        )
        event["fields"]["report_date"] = reports[i] if i < len(reports) else ""
        events.append(event)
    return events


def aw_from_sec_payload(getter: Any):
    """``aw_get`` stub that serves the filings of a test's EDGAR-shaped ``getter`` payload."""

    async def _aw_get(fn: Any, path: str, params: dict[str, Any] | None = None):  # noqa: ARG001
        payload = getter("", {}, 0)
        if hasattr(payload, "__await__"):
            payload = await payload
        recent = ((payload or {}).get("filings") or {}).get("recent") or {}
        return FakeAwResponse(filings_from_recent(recent)), None

    return _aw_get
