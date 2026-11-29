"""SEC EDGAR filing bodies for the M&A deal scanner (keyless).

DATA PIPELINE:
    Source: the document named by an EDGAR full-text search hit, under
    https://www.sec.gov/Archives/edgar/data/<CIK>/<accession without dashes>/<file>
    Free public. SEC asks for a descriptive User-Agent and fair use (10 req/s).

Only the first ``MAX_BYTES`` of a document are read. Merger terms sit near the
front of an 8-K, its merger agreement exhibit or a press release; a proxy or S-4
is long, and a capped read keeps the scan responsive. The caller sees the
truncation through ``truncated`` and never treats a cut-off read as complete.
"""

from __future__ import annotations

import asyncio
import os
from typing import Any

import httpx

from showme.analytical.deal_parser import html_to_text
from showme.engine.core.base_data_source import BaseDataSource, DataKind, DataRequest, DataSourceError

MAX_BYTES = 1_500_000
_CONCURRENCY = 3
_ALLOWED_HOSTS = ("https://www.sec.gov/Archives/edgar/data/",)


class SECFilingBodies(BaseDataSource):
    """Reads the text of one EDGAR filing document (HTML or plain text), capped in size."""

    name = "sec_filing_bodies"
    supported_kinds = (DataKind.EVENTS, DataKind.OTHER)
    rate_limit_rps = 3.0
    requires_api_key = False

    def __init__(self, config: dict[str, Any] | None = None, *, transport: Any = None) -> None:
        super().__init__(config)
        ua = os.environ.get("SEC_EDGAR_USER_AGENT", "ShowMe dev showme@example.com")
        self._headers = {"User-Agent": ua, "Accept": "text/html,text/plain"}
        self._transport = transport
        self._client: httpx.AsyncClient | None = None
        self._sem = asyncio.Semaphore(_CONCURRENCY)

    async def _client_(self) -> httpx.AsyncClient:
        if self._client is None:
            kwargs: dict[str, Any] = {"headers": self._headers, "timeout": 15, "follow_redirects": True}
            if self._transport is not None:
                kwargs["transport"] = self._transport
            self._client = httpx.AsyncClient(**kwargs)
        return self._client

    async def document(self, url: str) -> dict[str, Any]:
        """Visible text of one filing document.

        Returns ``{"url", "text", "truncated", "bytes"}``. Raises DataSourceError for a
        URL outside the EDGAR archive, an HTTP error or a transport failure.
        """
        if not url or not url.startswith(_ALLOWED_HOSTS):
            raise DataSourceError("sec_filing_bodies: URL is not an EDGAR archive document")
        client = await self._client_()
        async with self._sem:
            try:
                async with client.stream("GET", url) as resp:
                    if resp.status_code != 200:
                        raise DataSourceError(f"sec_filing_bodies: HTTP {resp.status_code} for {url}")
                    chunks: list[bytes] = []
                    total = 0
                    truncated = False
                    async for chunk in resp.aiter_bytes():
                        room = MAX_BYTES - total
                        if room <= 0:
                            truncated = True
                            break
                        chunks.append(chunk[:room])
                        total += min(len(chunk), room)
                        if len(chunk) > room:
                            truncated = True
                            break
            except httpx.HTTPError as exc:
                raise DataSourceError(f"sec_filing_bodies: {str(exc) or type(exc).__name__}") from exc
        raw = b"".join(chunks).decode("utf-8", errors="replace")
        return {"url": url, "text": html_to_text(raw), "truncated": truncated, "bytes": total}

    async def fetch(self, request: DataRequest) -> Any:
        url = (request.extra or {}).get("url")
        if not url:
            raise DataSourceError("sec_filing_bodies requires a document url")
        return await self.document(str(url))
