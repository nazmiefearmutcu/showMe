"""TradingEconomics adapter (authenticated API key required)."""

from __future__ import annotations

import os
from typing import Any
from urllib.parse import quote

from showme.secret_store import LiveVaultKey

import httpx

from showme.engine.core.base_data_source import BaseDataSource, DataKind, DataRequest, DataSourceError
from showme.providers.base import get_redacted


class TradingEconomicsAdapter(LiveVaultKey, BaseDataSource):
    name = "tradingeconomics"
    supported_kinds = (DataKind.ECON_SERIES, DataKind.EVENTS)
    rate_limit_rps = 1.0
    requires_api_key = True
    api_key_env = "TRADINGECONOMICS_API_KEY"

    def __init__(self, config: dict[str, Any] | None = None) -> None:
        super().__init__(config)
        self.base_url = (config or {}).get("base_url", "https://api.tradingeconomics.com")
        self._client: httpx.AsyncClient | None = None

    async def _client_(self) -> httpx.AsyncClient:
        if self._client is None:
            self._client = httpx.AsyncClient(base_url=self.base_url, timeout=self.timeout_seconds)
        return self._client

    async def aclose(self) -> None:
        """Close the HTTP client opened by this adapter instance (safe to call twice)."""
        if self._client is not None:
            await self._client.aclose()
            self._client = None

    async def calendar(self, country: str | None = None,
                       importance: int | None = None,
                       start: str | None = None, end: str | None = None) -> list[dict[str, Any]]:
        if not self.api_key or self.api_key.casefold() == "guest:guest":
            raise DataSourceError("TRADINGECONOMICS_API_KEY not set")
        client = await self._client_()
        params = {"c": self.api_key, "f": "json"}
        path = "/calendar"
        if country:
            path = f"/calendar/country/{country}"
        if importance:
            params["importance"] = importance
        if start and end:
            # /calendar/country/{country}/{start}/{end} is valid too —
            # dropping the range just because a country was given returns
            # the full country calendar instead of the requested window.
            path = f"{path}/{start}/{end}"
        r = await get_redacted(client, path, params=params, secrets=(self.api_key,))
        return r.json() or []

    async def fetch(self, request: DataRequest) -> Any:
        if request.kind == DataKind.EVENTS:
            country = request.extra.get("country")
            return await self.calendar(country=country, importance=request.extra.get("importance"),
                                        start=request.extra.get("start"), end=request.extra.get("end"))
        if request.kind == DataKind.ECON_SERIES:
            if not self.api_key or self.api_key.casefold() == "guest:guest":
                raise DataSourceError("TRADINGECONOMICS_API_KEY not set")
            ind = request.extra.get("indicator", "gdp")
            country = request.extra.get("country", "united states")
            client = await self._client_()
            r = await get_redacted(client, f"/historical/country/{country}/indicator/{ind}",
                                   params={"c": self.api_key, "f": "json"}, secrets=(self.api_key,))
            return r.json()
        raise DataSourceError(f"unsupported kind {request.kind}")

    def has_key(self) -> bool:
        """True when a real key resolves (env or OS vault); the guest key does not count."""
        key = (self.api_key or "").strip()
        return bool(key) and key.casefold() != "guest:guest"

    def _require_key(self) -> str:
        if not self.has_key():
            raise DataSourceError("TRADINGECONOMICS_API_KEY not set")
        return self.api_key.strip()

    async def country_history(self, country: str, indicator: str) -> list[dict[str, Any]]:
        """Historical rows of one indicator for one TE country name (``/historical/country/...``).

        Each row is what TE returns: ``Country``, ``Category``, ``Date``, ``Value``, ``Frequency``.
        """
        key = self._require_key()
        client = await self._client_()
        path = f"/historical/country/{quote(country.strip().lower(), safe='')}/indicator/{quote(indicator.strip().lower(), safe='')}"
        response = await get_redacted(client, path, params={"c": key, "f": "json"}, secrets=(key,))
        rows = response.json()
        return [row for row in rows if isinstance(row, dict)] if isinstance(rows, list) else []

    async def bond_yields(self) -> list[dict[str, Any]]:
        """Government bond rows from ``/markets/bonds`` (``Country``, ``Name``, ``Last``, ``Previous``, ``Date``)."""
        key = self._require_key()
        client = await self._client_()
        response = await get_redacted(client, "/markets/bonds", params={"c": key, "f": "json"}, secrets=(key,))
        rows = response.json()
        return [row for row in rows if isinstance(row, dict)] if isinstance(rows, list) else []
