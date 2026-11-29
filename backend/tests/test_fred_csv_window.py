"""Keyless FRED requests ask for the needed window only (cosd), not the full history."""

import asyncio

from showme.engine.functions import _fred_csv


class _Resp:
    text = "observation_date,DGS10\n2026-11-24,4.91\n2026-11-25,4.85\n"

    def raise_for_status(self):
        return None


class _Client:
    def __init__(self):
        self.urls = []

    async def get(self, url, timeout=None):
        self.urls.append(url)
        return _Resp()


def test_lookback_requests_a_window(monkeypatch):
    monkeypatch.setattr(_fred_csv, "_cache", {})
    client = _Client()
    frame = asyncio.run(_fred_csv.fetch_fred_csv_series("DGS10", client=client, lookback_days=365))
    assert frame is not None and not frame.empty
    assert "&cosd=" in client.urls[0]


def test_no_lookback_fetches_full_series(monkeypatch):
    monkeypatch.setattr(_fred_csv, "_cache", {})
    client = _Client()
    asyncio.run(_fred_csv.fetch_fred_csv_series("DGS10", client=client))
    assert "cosd" not in client.urls[0]
