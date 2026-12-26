"""Equibles adapter — speaker-attributed earnings-call transcripts (optional, keyed).

DATA PIPELINE:
    Source: https://api.equibles.com/v1 (docs: https://equibles.com/docs/api)
    Plan: free key, 100 requests/day; one transcript costs about 3 requests
    Data use: private use on the free plan. Showing the data to other people has
    its own terms: https://equibles.com/docs/licensing
"""

from __future__ import annotations

import time
from typing import Any

import httpx

from showme.engine.core.base_data_source import (
    BaseDataSource, DataKind, DataRequest, DataSourceError, RateLimitError,
)
from showme.providers.base import raise_for_status_redacted, redact_secrets
from showme.secret_store import LiveVaultKey

_TURNS_PER_PAGE = 200   # the API's maximum
_MAX_TURN_PAGES = 5
_EVENTS_LIMIT = 100     # the API's maximum: about 25 years of quarterly calls


class EquiblesNotFound(DataSourceError):
    """Equibles answered, but holds no such call. Not an outage."""


class EquiblesAdapter(LiveVaultKey, BaseDataSource):
    name = "equibles"
    supported_kinds = (DataKind.EVENTS,)
    rate_limit_rps = 2.0
    requires_api_key = True
    api_key_env = "EQUIBLES_API_KEY"

    def __init__(self, config: dict[str, Any] | None = None) -> None:
        super().__init__(config)
        self.base_url = (config or {}).get("base_url", "https://api.equibles.com/v1")
        self._client: httpx.AsyncClient | None = None
        # (key, monotonic deadline) of the last 429. A new key is not held back by it.
        self._limited: tuple[str, float] | None = None

    async def _client_(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = httpx.AsyncClient(base_url=self.base_url, timeout=self.timeout_seconds)
        return self._client

    async def _get(self, endpoint: str, **params: Any) -> dict[str, Any]:
        key = self.api_key
        if not key:
            raise DataSourceError("EQUIBLES_API_KEY not set")
        if self._limited and self._limited[0] == key and time.monotonic() < self._limited[1]:
            raise RateLimitError("request limit reached; not asked again before it resets")
        client = await self._client_()
        try:
            r = await client.get(endpoint, params=params, headers={"Authorization": f"Bearer {key}"})
            if r.status_code == 429:
                self._limited = (key, time.monotonic() + _retry_after(r))
                raise RateLimitError(redact_secrets(_error_message(r) or "request limit reached", key))
            if r.status_code == 404:
                raise EquiblesNotFound(redact_secrets(_error_message(r) or "not found", key))
            raise_for_status_redacted(r, key)
            payload = r.json()
            if not isinstance(payload, dict):
                raise DataSourceError("unexpected response shape")
        except EquiblesNotFound:
            self._record_success()  # the provider is up; it has no such row
            raise
        except Exception as exc:
            self._record_failure(exc)
            raise
        self._record_success()
        return payload

    async def fetch(self, request: DataRequest) -> Any:
        sym = (request.instrument.symbol if request.instrument else None) or (
            request.symbols[0] if request.symbols else None
        )
        if not sym:
            raise DataSourceError("Equibles needs symbol")
        if request.kind == DataKind.EVENTS:
            return await self.earnings_calls(sym)
        raise DataSourceError(f"unsupported kind {request.kind}")

    # ── Helpers used by TRAN ──
    async def earnings_calls(self, symbol: str) -> list[dict[str, Any]]:
        """Earnings calls on file for ``symbol``, newest first."""
        payload = await self._get(
            f"/stocks/{symbol}/investor-events", eventType="EarningsCall", limit=_EVENTS_LIMIT,
        )
        return [e for e in payload.get("data") or [] if isinstance(e, dict)]

    async def call_transcript(
        self, symbol: str, fiscal_year: int | None = None, fiscal_quarter: int | None = None,
    ) -> dict[str, Any]:
        """One call as ``{event, turns, corrections, qa_start}``; the newest one by default.

        ``qa_start`` is the index of the first Q&A turn, or None when it is unknown.
        """
        wanted = (fiscal_year, fiscal_quarter) if fiscal_year and fiscal_quarter else None
        event = next(
            (
                e for e in await self.earnings_calls(symbol)
                if e.get("status") == "Concluded" and e.get("fiscalYear") and e.get("fiscalQuarter")
                and (wanted is None or (e["fiscalYear"], e["fiscalQuarter"]) == wanted)
            ),
            None,
        )
        # A newest call that is not transcribed yet is reported as missing: answering with an
        # older quarter would hide a newer earnings release from the caller's next source.
        if event is None or not event.get("hasTranscript"):
            label = f" for FY{wanted[0]} Q{wanted[1]}" if wanted else ""
            raise EquiblesNotFound(f"no earnings call transcript on file for {symbol}{label}")
        path = f"/stocks/{symbol}/earnings-calls/{event['fiscalYear']}/{event['fiscalQuarter']}"

        turns: list[dict[str, Any]] = []
        corrections: list[dict[str, Any]] = []
        for page in range(_MAX_TURN_PAGES):
            payload = await self._get(f"{path}/speakers", limit=_TURNS_PER_PAGE, offset=len(turns))
            rows = payload.get("data") or []
            turns.extend(rows)
            if page == 0:
                corrections = payload.get("corrections") or []
            if not rows or not payload.get("hasMore"):
                break
        else:
            raise DataSourceError(f"transcript is longer than {_MAX_TURN_PAGES * _TURNS_PER_PAGE} turns")

        # The Q&A boundary is a refinement: losing it must not lose the transcript.
        qa_start: int | None = None
        try:
            start = (await self._get(f"{path}/questions")).get("qaStartTurnIndex")
            qa_start = start if isinstance(start, int) else None
        except (DataSourceError, httpx.HTTPError, ValueError):
            pass
        return {"event": event, "turns": turns, "corrections": corrections, "qa_start": qa_start}


def _retry_after(response: httpx.Response) -> float:
    try:
        return max(1.0, float(response.headers.get("Retry-After", "")))
    except ValueError:
        return 60.0


def _error_message(response: httpx.Response) -> str:
    try:
        return str(response.json()["error"]["message"])
    except (ValueError, KeyError, TypeError):
        return ""
