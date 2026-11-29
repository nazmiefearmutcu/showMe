"""Global Trade Alert (GTA) interventions adapter. Requires a free API key in ``GTA_API_KEY``.

Without the key no request is made and the caller reports ``key_missing``. The request shape
(POST to the v1 data endpoint, ``Authorization: APIKey`` header, JSON body) is the documented
public one; field names in the answer are read defensively, so an absent field is null rather
than invented. Verify against a live key before relying on a field.
"""

from __future__ import annotations

import os
from datetime import date, timedelta
from typing import Any

import httpx

GTA_URL = "https://api.globaltradealert.org/api/v1/data/"
KEY_ENV = "GTA_API_KEY"
MAX_LIMIT = 500
USER_AGENT = "showMe-terminal/1.0 (desktop; trade policy feed)"


class GTAError(Exception):
    """GTA could not answer. The message is shown as the reason."""


def api_key() -> str | None:
    return (os.environ.get(KEY_ENV) or "").strip() or None


def key_status() -> dict[str, Any]:
    if api_key():
        return {"status": "configured", "reason": None, "env": KEY_ENV}
    return {
        "status": "key_missing",
        "reason": f"Global Trade Alert needs a free API key. Set {KEY_ENV} to load interventions.",
        "env": KEY_ENV,
    }


def _text(value: Any) -> str | None:
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def _http_url(value: Any) -> str | None:
    """Only http(s) links leave the adapter; javascript:, data: and other schemes become null."""
    text = _text(value)
    if text is None:
        return None
    return text if text.casefold().startswith(("https://", "http://")) else None


def normalise(row: dict[str, Any]) -> dict[str, Any]:
    """Map one GTA row to the public shape. Absent fields stay null."""
    return {
        "date_announced": _text(row.get("date_announced")),
        "country": _text(row.get("implementing_jurisdiction") or row.get("country")),
        "affected": _text(row.get("affected_jurisdictions") or row.get("affected_country")),
        "intervention_type": _text(row.get("intervention_type") or row.get("measure_type")),
        "sector": _text(row.get("affected_sector") or row.get("sector") or row.get("product_sector")),
        "status": _text(row.get("in_force_today") if isinstance(row.get("in_force_today"), str) else (
            "in force" if row.get("in_force_today") is True else ("not in force" if row.get("in_force_today") is False else None)
        )),
        "source_url": _http_url(row.get("source") or row.get("url")),
        "id": row.get("id"),
    }


async def fetch_interventions(
    *,
    days: int,
    limit: int = 200,
    client: httpx.AsyncClient | None = None,
) -> list[dict[str, Any]]:
    """Return normalised interventions announced in the last ``days`` days."""
    key = api_key()
    if not key:
        raise GTAError(key_status()["reason"] or "GTA key missing")
    since = (date.today() - timedelta(days=max(1, days))).isoformat()
    body = {"limit": max(1, min(limit, MAX_LIMIT)), "date_announced_gte": since}
    owns = client is None
    http = client or httpx.AsyncClient(timeout=httpx.Timeout(25.0, connect=10.0))
    try:
        try:
            resp = await http.post(
                GTA_URL,
                json=body,
                headers={"Authorization": f"APIKey {key}", "User-Agent": USER_AGENT},
            )
        except httpx.HTTPError as exc:
            raise GTAError(f"Global Trade Alert unreachable: {type(exc).__name__}") from exc
    finally:
        if owns:
            await http.aclose()
    if resp.status_code in (401, 403):
        raise GTAError("Global Trade Alert rejected the key (HTTP %d)." % resp.status_code)
    if resp.status_code != 200:
        raise GTAError(f"Global Trade Alert answered HTTP {resp.status_code}")
    try:
        payload = resp.json()
    except ValueError as exc:
        raise GTAError("Global Trade Alert returned a non-JSON answer") from exc
    rows = payload.get("results") if isinstance(payload, dict) else payload
    if not isinstance(rows, list):
        raise GTAError("Global Trade Alert answer had no result list")
    return [normalise(r) for r in rows if isinstance(r, dict)]
