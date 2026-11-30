"""Public-address guard for user-supplied RSS feed URLs (SSRF).

The feed probe runs inside the terminal's own process, so an arbitrary URL could reach a loopback
service, a LAN host or a cloud metadata endpoint. ``assert_public_feed_url`` refuses a URL whose host
is a local name or resolves to any non-global address. The RSS adapter calls it before every request
the probe makes, including each redirect hop, so a public feed cannot redirect into the private network.

Residual risk, stated plainly: the host is resolved here and then resolved again by the HTTP client
when it connects. A DNS answer that changes between the two lookups (DNS rebinding) is not caught.
Pinning the connection to the checked address would close that gap; it is not done here.
"""

from __future__ import annotations

import asyncio
import ipaddress
import socket
from urllib.parse import urlsplit


class FeedUrlRejected(ValueError):
    """The feed URL uses a scheme that is not allowed or targets a non-public destination."""


# A name lookup that takes longer than this is refused: the OS resolver can stall for many seconds, and
# the guard runs before the probe's own timeout starts, so it must bound itself.
DNS_TIMEOUT_S = 5.0

_BLOCKED_HOSTNAMES = frozenset({"localhost", "localhost.localdomain", "metadata", "metadata.google.internal"})
_BLOCKED_SUFFIXES = (".localhost", ".localdomain", ".local", ".internal", ".lan", ".home.arpa")


def is_public_address(addr: ipaddress.IPv4Address | ipaddress.IPv6Address) -> bool:
    """True only for a globally routable address. IPv4-mapped IPv6 is judged by its IPv4 part."""
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        addr = addr.ipv4_mapped
    if (
        addr.is_private
        or addr.is_loopback
        or addr.is_link_local
        or addr.is_multicast
        or addr.is_reserved
        or addr.is_unspecified
    ):
        return False
    return addr.is_global


async def resolve_host(host: str, port: int) -> list[str]:
    """Every address the host resolves to. Tests replace this; it is never reached from a test."""
    loop = asyncio.get_running_loop()
    infos = await loop.getaddrinfo(host, port, type=socket.SOCK_STREAM)
    return [str(info[4][0]) for info in infos]


async def assert_public_feed_url(url: str, *, timeout: float = DNS_TIMEOUT_S) -> None:
    """Raise ``FeedUrlRejected`` unless ``url`` is http(s) and every address its host resolves to is public.

    A lookup that does not answer within ``timeout`` seconds, or a name the resolver rejects, is refused.
    """
    parts = urlsplit((url or "").strip())
    scheme = (parts.scheme or "").lower()
    if scheme not in ("http", "https"):
        raise FeedUrlRejected(f"feed url scheme must be http or https, not {scheme or 'none'!r}")
    host = (parts.hostname or "").lower().rstrip(".")
    if not host:
        raise FeedUrlRejected("feed url has no host")
    if host in _BLOCKED_HOSTNAMES or host.endswith(_BLOCKED_SUFFIXES):
        raise FeedUrlRejected(f"host {host!r} is a local name, not a public feed")
    try:
        port = parts.port or (443 if scheme == "https" else 80)
    except ValueError as exc:
        raise FeedUrlRejected("feed url port is not valid") from exc
    try:
        addresses = await asyncio.wait_for(resolve_host(host, port), timeout=timeout)
    except TimeoutError as exc:
        raise FeedUrlRejected(f"host {host!r} did not resolve within {timeout:g} s") from exc
    except (OSError, UnicodeError) as exc:
        # UnicodeError: a label the IDNA codec rejects (for example one longer than 63 characters).
        reason = getattr(exc, "strerror", None) or type(exc).__name__
        raise FeedUrlRejected(f"cannot resolve host {host!r}: {reason}") from exc
    if not addresses:
        raise FeedUrlRejected(f"host {host!r} did not resolve")
    for raw in addresses:
        try:
            ip = ipaddress.ip_address(raw.split("%", 1)[0])
        except ValueError as exc:
            raise FeedUrlRejected(f"host {host!r} returned an unparseable address") from exc
        if not is_public_address(ip):
            raise FeedUrlRejected(f"host {host!r} resolves to a non-public address")


__all__ = ["FeedUrlRejected", "assert_public_feed_url", "is_public_address", "resolve_host"]
