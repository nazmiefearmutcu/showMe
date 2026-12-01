"""CSV/URL feed guard: every IP spelling, names that resolve locally, and each redirect hop.

No test touches DNS or the network: ``resolve_host`` is patched and httpx uses a mock transport.
"""

from __future__ import annotations

import asyncio

import httpx
import pytest

from showme.engine.data_sources.feeds import csv_feed_adapter as feed


def _run(coro):
    return asyncio.run(coro)


def _public_dns(monkeypatch, table: dict[str, list[str]]) -> None:
    """Patch name resolution; a name missing from the table resolves to a public address."""
    monkeypatch.setattr(feed, "resolve_host", lambda host: table.get(host, ["93.184.216.34"]))


@pytest.mark.parametrize(
    "url",
    [
        "http://2130706433/a.csv",  # integer spelling of 127.0.0.1
        "http://127.1/a.csv",  # short dotted form
        "http://0x7f000001/a.csv",  # hex spelling
        "http://0/a.csv",  # 0.0.0.0
        "http://localhost./a.csv",  # trailing dot on a localhost name
        "http://[::ffff:127.0.0.1]/a.csv",  # IPv4-mapped loopback
        "http://[fe80::1]/a.csv",  # link-local IPv6
        "http://10.0.0.5/a.csv",
        "http://169.254.169.254/latest/meta-data",
        "ftp://example.test/a.csv",  # only http and https are fetched
    ],
)
def test_literal_spellings_of_local_addresses_are_refused_without_dns(url):
    assert feed.private_host_reason(url) is not None


def test_public_literal_and_public_name_pass_the_literal_check():
    assert feed.private_host_reason("https://8.8.8.8/a.csv") is None
    assert feed.private_host_reason("https://feeds.example.test/a.csv") is None


def test_name_that_resolves_to_loopback_is_refused_before_any_request(monkeypatch):
    _public_dns(monkeypatch, {"nip.example.test": ["127.0.0.1"]})
    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(str(request.url))
        return httpx.Response(200, text="a\n1\n")

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    out = _run(feed.load_feed("https://nip.example.test/a.csv", client=client))
    assert out["status"] == "input_error"
    assert calls == []


def test_name_with_mixed_public_and_private_addresses_is_refused(monkeypatch):
    _public_dns(monkeypatch, {"mixed.example.test": ["93.184.216.34", "10.1.2.3"]})
    out = _run(feed.check_url("https://mixed.example.test/a.csv"))
    assert out == "Local network addresses are not fetched."


def test_name_that_does_not_resolve_is_refused(monkeypatch):
    def fail(host: str) -> list[str]:
        raise OSError("no such host")

    monkeypatch.setattr(feed, "resolve_host", fail)
    out = _run(feed.check_url("https://missing.example.test/a.csv"))
    assert out == "The host name does not resolve."


def test_redirect_to_a_private_address_is_never_requested(monkeypatch):
    _public_dns(monkeypatch, {})
    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(str(request.url))
        if request.url.host == "start.example.test":
            return httpx.Response(302, headers={"location": "http://127.0.0.1:8000/secret"})
        return httpx.Response(200, text="a\n1\n")

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    out = _run(feed.load_feed("https://start.example.test/a.csv", client=client))
    assert out["status"] == "input_error"
    assert "Redirected to a refused address" in out["reason"]
    assert calls == ["https://start.example.test/a.csv"]


def test_redirect_to_a_public_address_is_followed_and_read(monkeypatch):
    _public_dns(monkeypatch, {})
    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(str(request.url))
        if request.url.path == "/a.csv":
            return httpx.Response(301, headers={"location": "/final/data.csv"})
        return httpx.Response(200, text="a,b\n1,2\n")

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    out = _run(feed.load_feed("https://start.example.test/a.csv", client=client))
    assert out["status"] == "ok"
    assert out["data_mode"] == "live"
    assert calls == ["https://start.example.test/a.csv", "https://start.example.test/final/data.csv"]


def test_redirect_loop_stops_after_the_cap(monkeypatch):
    _public_dns(monkeypatch, {})
    calls: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(str(request.url))
        return httpx.Response(302, headers={"location": "https://loop.example.test/again.csv"})

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    out = _run(feed.load_feed("https://loop.example.test/a.csv", client=client))
    assert out["status"] == "input_error"
    assert "redirects" in out["reason"]
    assert len(calls) == feed.MAX_REDIRECTS + 1


def test_the_resolver_is_only_asked_about_the_host_name(monkeypatch):
    seen: list[str] = []

    def record(host: str) -> list[str]:
        seen.append(host)
        return ["93.184.216.34"]

    monkeypatch.setattr(feed, "resolve_host", record)

    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text="a\n1\n")

    client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    out = _run(feed.load_feed("https://feeds.example.test:8443/a.csv", client=client))
    assert out["status"] == "ok"
    assert seen == ["feeds.example.test"]
