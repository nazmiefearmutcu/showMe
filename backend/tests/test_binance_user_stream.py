"""Binance spot user-data stream: execution reports, listenKey and not_configured.

No network: the listenKey request and the socket are scripted fakes.
"""
from __future__ import annotations

import asyncio
import json

import pytest

from showme.brokers import binance_user_stream as bus
from showme.brokers.binance_user_stream import (
    BinanceStreamError,
    BinanceUserDataStream,
    parse_execution_report,
)


def _report(status: str, **extra) -> dict:
    base = {
        "e": "executionReport",
        "E": 1_700_000_000_000,
        "s": "BTCUSDT",
        "S": "BUY",
        "o": "LIMIT",
        "q": "0.50000000",
        "p": "30000.00",
        "i": 987654,
        "X": status,
        "z": "0.00000000",
        "Z": "0.00000000",
        "L": "0.00000000",
    }
    base.update(extra)
    return base


def test_parse_maps_binance_statuses_to_hub_states():
    assert parse_execution_report(_report("NEW"))["state"] == "accepted"
    assert parse_execution_report(_report("CANCELED"))["state"] == "cancelled"
    assert parse_execution_report(_report("REJECTED"))["state"] == "rejected"
    assert parse_execution_report(_report("EXPIRED"))["state"] == "expired"


def test_partial_fill_carries_average_and_last_price():
    fields = parse_execution_report(_report(
        "PARTIALLY_FILLED", z="0.20000000", Z="6100.00000000", L="30500.00000000",
    ))
    assert fields["state"] == "partially_filled"
    assert fields["filled_quantity"] == pytest.approx(0.2)
    assert fields["avg_fill_price"] == pytest.approx(30500.0)
    assert fields["last_fill_price"] == pytest.approx(30500.0)
    assert fields["source"] == "binance"
    assert fields["order_id"] == "987654"
    assert fields["symbol"] == "BTCUSDT"
    assert fields["side"] == "BUY"
    assert fields["event_at"].startswith("2023-11-14T")


def test_filled_uses_cumulative_quote_over_base_for_average():
    fields = parse_execution_report(_report(
        "FILLED", z="0.50000000", Z="15100.00000000", L="30000.00000000",
    ))
    assert fields["state"] == "filled"
    assert fields["avg_fill_price"] == pytest.approx(30200.0)


def test_new_order_never_invents_a_fill_price():
    fields = parse_execution_report(_report("NEW", z="0", Z="0", L="0"))
    assert fields["avg_fill_price"] is None
    assert fields["last_fill_price"] is None


def test_missing_cumulative_quote_gives_no_average():
    fields = parse_execution_report(_report("FILLED", z="0.5", Z=None, L="30000"))
    assert fields["avg_fill_price"] is None


@pytest.mark.parametrize("message", [
    None,
    "text",
    {"e": "outboundAccountPosition"},
    _report("PENDING_CANCEL"),
    _report("REPLACED"),
])
def test_non_order_frames_are_ignored(message):
    assert parse_execution_report(message) is None


def test_status_not_configured_without_keys_and_no_socket(monkeypatch):
    monkeypatch.delenv("BINANCE_API_KEY", raising=False)
    monkeypatch.delenv("BINANCE_API_SECRET", raising=False)
    stream = BinanceUserDataStream(api_key="", secret="")
    assert stream.configured is False
    assert stream.status()["state"] == "not_configured"
    assert "BINANCE_API_KEY" in stream.status()["reason"]
    calls: list = []

    async def http(*args):
        calls.append(args)
        return {}

    stream = BinanceUserDataStream(api_key="", secret="", http=http)
    asyncio.run(stream.run(lambda **_: None))
    assert calls == []


def test_status_configured_with_keys(monkeypatch):
    stream = BinanceUserDataStream(api_key="k", secret="s")
    assert stream.configured is True
    assert stream.status()["state"] == "configured"


def test_keys_read_from_environment(monkeypatch):
    monkeypatch.setenv("BINANCE_API_KEY", "env-key")
    monkeypatch.setenv("BINANCE_API_SECRET", "env-secret")
    assert BinanceUserDataStream().configured is True


def test_create_listen_key_sends_key_header_and_reads_key():
    seen: list = []

    async def http(method, url, headers, params):
        seen.append((method, url, headers, params))
        return {"listenKey": "abc123"}

    stream = BinanceUserDataStream(api_key="k", secret="s", http=http)
    assert asyncio.run(stream.create_listen_key()) == "abc123"
    method, url, headers, params = seen[0]
    assert method == "POST"
    assert url == "https://api.binance.com/api/v3/userDataStream"
    assert headers == {"X-MBX-APIKEY": "k"}
    assert params is None


def test_missing_listen_key_is_a_stream_error():
    async def http(*_args):
        return {}

    stream = BinanceUserDataStream(api_key="k", secret="s", http=http)
    with pytest.raises(BinanceStreamError):
        asyncio.run(stream.create_listen_key())


class _FakeSocket:
    def __init__(self, frames: list[str]) -> None:
        self._frames = frames

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    def __aiter__(self):
        async def gen():
            for frame in self._frames:
                yield frame

        return gen()


def test_run_publishes_execution_reports_and_skips_other_frames():
    frames = [
        json.dumps({"e": "outboundAccountPosition"}),
        json.dumps(_report("NEW")),
        "not json{",
        json.dumps(_report("FILLED", z="0.5", Z="15000", L="30000")),
    ]
    opened: list[str] = []

    def connect(url):
        opened.append(url)
        return _FakeSocket(frames)

    async def http(method, url, headers, params):
        return {"listenKey": "key-1"}

    published: list[dict] = []
    stream = BinanceUserDataStream(api_key="k", secret="s", connect=connect, http=http,
                                   ws_url="wss://example.test/ws")
    asyncio.run(stream.run(lambda **fields: published.append(fields), max_frames=4))
    assert opened == ["wss://example.test/ws/key-1"]
    assert [p["state"] for p in published] == ["accepted", "filled"]
    assert published[1]["avg_fill_price"] == pytest.approx(30000.0)


def test_run_reports_listen_key_failure_without_publishing():
    async def http(*_args):
        raise RuntimeError("401 unauthorized")

    published: list[dict] = []
    stream = BinanceUserDataStream(api_key="k", secret="s", http=http,
                                   connect=lambda url: _FakeSocket([]))
    asyncio.run(stream.run(lambda **fields: published.append(fields), max_frames=1))
    assert published == []


def test_keepalive_interval_is_thirty_minutes():
    assert bus.KEEPALIVE_SECONDS == 1800
