"""Review fixes for the connector catalogue: a bounded feed download and a bounded driver probe.

No test touches DNS or the network: name resolution is patched and httpx uses a mock transport.
"""

from __future__ import annotations

import asyncio
import time

import httpx

from showme.engine.data_sources import connector_driver_adapters as drv
from showme.engine.data_sources.feeds import csv_feed_adapter as feed


def _run(coro):
    return asyncio.run(coro)


class _EndlessBody(httpx.AsyncByteStream):
    """A body that would be far larger than the cap; counts the chunks actually read."""

    def __init__(self) -> None:
        self.sent = 0

    async def __aiter__(self):
        for _ in range(200):
            self.sent += 1
            yield b"x" * 65_536

    async def aclose(self) -> None:
        return None


def test_oversized_feed_stops_reading_at_the_cap(monkeypatch):
    monkeypatch.setattr(feed, "resolve_host", lambda host: ["93.184.216.34"])
    body = _EndlessBody()

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, stream=body, headers={"content-type": "text/csv"})

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    out = _run(feed.load_feed("https://big.example.test/a.csv", client=client))
    assert out["status"] == "input_error"
    assert "larger than" in out["reason"]
    # 200 chunks of 64 KiB is 12.5 MiB; the 2 MB cap stops the read after a few dozen chunks.
    assert body.sent < 40


def test_feed_under_the_cap_is_read_as_live_rows(monkeypatch):
    monkeypatch.setattr(feed, "resolve_host", lambda host: ["93.184.216.34"])

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content="ticker,close\nAAA,1.5\nBBB,\n".encode("utf-8"),
                              headers={"content-type": "text/csv; charset=utf-8"})

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    out = _run(feed.load_feed("https://small.example.test/a.csv", client=client))
    assert out["status"] == "ok"
    assert out["data_mode"] == "live"
    assert out["row_count"] == 2
    assert out["rows"][1]["close"] is None  # an empty cell stays a missing value


def test_probe_that_never_answers_is_a_status_not_a_hang(monkeypatch):
    monkeypatch.setattr(drv, "PROBE_TIMEOUT_S", 0.05)

    def slow(get, mod):
        time.sleep(0.5)
        return {"status": "ok"}

    monkeypatch.setitem(drv.PROBES, "slowfake", ("json", (), slow))
    out = _run(drv.run("slowfake", lambda name: ""))
    assert out["status"] == "provider_unavailable"
    assert "did not answer within" in out["reason"]
