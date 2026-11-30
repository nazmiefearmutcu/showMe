"""The public-address guard for user feed URLs. Name resolution is replaced; nothing touches the network."""

from __future__ import annotations

import ipaddress

import pytest

from showme.engine.services import feed_url_guard
from showme.engine.services.feed_url_guard import FeedUrlRejected, assert_public_feed_url, is_public_address


def _fake_dns(answers: dict[str, list[str]]):
    async def resolve(host: str, port: int) -> list[str]:  # noqa: ARG001
        if host not in answers:
            raise OSError(11001, "getaddrinfo failed")
        return answers[host]

    return resolve


@pytest.mark.parametrize(
    "address",
    ["127.0.0.1", "10.1.2.3", "172.16.0.9", "192.168.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
     "224.0.0.1", "::1", "fe80::1", "fc00::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1"],
)
def test_private_loopback_link_local_and_reserved_addresses_are_not_public(address):
    assert is_public_address(ipaddress.ip_address(address)) is False


@pytest.mark.parametrize("address", ["93.184.216.34", "8.8.8.8", "2606:4700:4700::1111"])
def test_global_addresses_are_public(address):
    assert is_public_address(ipaddress.ip_address(address)) is True


@pytest.mark.parametrize(
    "url",
    [
        "file:///etc/passwd",
        "ftp://feeds.example/rss",
        "javascript:alert(1)",
        "https://",
        "http://localhost/feed",
        "http://intranet.localhost/feed",
        "http://printer.local/feed",
        "http://db.internal/feed",
        "http://metadata/feed",
    ],
)
async def test_non_http_and_local_names_are_refused_without_resolution(monkeypatch, url):
    async def must_not_resolve(host: str, port: int) -> list[str]:  # noqa: ARG001
        raise AssertionError(f"resolved {host}")

    monkeypatch.setattr(feed_url_guard, "resolve_host", must_not_resolve)
    with pytest.raises(FeedUrlRejected):
        await assert_public_feed_url(url)


async def test_a_host_resolving_to_a_private_address_is_refused(monkeypatch):
    monkeypatch.setattr(feed_url_guard, "resolve_host", _fake_dns({"mixed.example": ["93.184.216.34", "10.0.0.5"]}))
    with pytest.raises(FeedUrlRejected, match="non-public"):
        await assert_public_feed_url("https://mixed.example/rss.xml")


async def test_a_public_host_passes(monkeypatch):
    monkeypatch.setattr(feed_url_guard, "resolve_host", _fake_dns({"news.example": ["93.184.216.34"]}))
    await assert_public_feed_url("https://news.example/rss.xml")


async def test_an_unresolvable_host_is_refused_not_allowed(monkeypatch):
    monkeypatch.setattr(feed_url_guard, "resolve_host", _fake_dns({}))
    with pytest.raises(FeedUrlRejected, match="cannot resolve"):
        await assert_public_feed_url("https://missing.example/rss.xml")


async def test_an_ip_literal_is_judged_by_its_address(monkeypatch):
    monkeypatch.setattr(feed_url_guard, "resolve_host", _fake_dns({"10.0.0.8": ["10.0.0.8"]}))
    with pytest.raises(FeedUrlRejected):
        await assert_public_feed_url("http://10.0.0.8/rss")


async def test_a_bad_port_is_refused(monkeypatch):
    monkeypatch.setattr(feed_url_guard, "resolve_host", _fake_dns({"news.example": ["93.184.216.34"]}))
    with pytest.raises(FeedUrlRejected, match="port"):
        await assert_public_feed_url("https://news.example:99999999/rss")


async def test_a_lookup_that_never_answers_is_refused_after_the_timeout(monkeypatch):
    async def hangs(host: str, port: int) -> list[str]:  # noqa: ARG001
        import asyncio

        await asyncio.sleep(3600)
        return ["93.184.216.34"]

    monkeypatch.setattr(feed_url_guard, "resolve_host", hangs)
    with pytest.raises(FeedUrlRejected, match="did not resolve within"):
        await assert_public_feed_url("https://slow.example/rss.xml", timeout=0.01)


async def test_a_name_the_idna_codec_rejects_is_refused_with_a_reason(monkeypatch):
    async def rejects(host: str, port: int) -> list[str]:  # noqa: ARG001
        raise UnicodeError("label too long")

    monkeypatch.setattr(feed_url_guard, "resolve_host", rejects)
    with pytest.raises(FeedUrlRejected, match="cannot resolve"):
        await assert_public_feed_url("https://" + "a" * 70 + ".example/rss.xml")
