"""Public, keyless instrument masters for lot-size checks.

A venue's instrument master is a file the venue publishes without a login. It is
fetched once a day, parsed into a lookup index and kept in memory, so an order gate
does not download a multi-megabyte file on every submit. A master that cannot be
fetched or parsed raises :class:`BrokerError`: the order gate then refuses the
quantity, it never passes an unchecked one.
"""
from __future__ import annotations

import asyncio
import gzip
import time
from collections.abc import Callable
from typing import Any

import httpx

from .base import BrokerError

MASTER_TTL_S = 24 * 3600.0
_GZIP_MAGIC = b"\x1f\x8b"
_TIMEOUT_S = 60.0
_cache: dict[str, tuple[float, Any]] = {}


class MasterSymbolError(BrokerError, ValueError):
    """A symbol the venue's master cannot address (a malformed key). A broker error for
    callers that expect one, and a ValueError so the order gate reports it as a bad request."""


def clear_master_cache() -> None:
    """Forget every cached master (tests use this; production relies on the TTL)."""
    _cache.clear()


async def load_master(
    key: str,
    url: str,
    parse: Callable[[bytes], Any],
    *,
    label: str,
    transport: Any | None = None,
) -> Any:
    """The parsed master at ``url``, cached under ``key`` for ``MASTER_TTL_S``.

    ``parse`` receives the raw body (gzip is unpacked first when the body carries the
    gzip signature) and returns the index. Any failure raises ``BrokerError``."""
    now = time.monotonic()
    hit = _cache.get(key)
    if hit is not None and now - hit[0] < MASTER_TTL_S:
        return hit[1]
    kwargs: dict[str, Any] = {"timeout": _TIMEOUT_S}
    if transport is not None:
        kwargs["transport"] = transport
    try:
        async with httpx.AsyncClient(**kwargs) as client:
            res = await client.get(url)
    except httpx.TransportError as exc:
        raise BrokerError(f"{label}: instrument master unreachable ({type(exc).__name__})") from exc
    if res.status_code != 200:
        raise BrokerError(f"{label}: instrument master returned HTTP {res.status_code}")
    # Decompressing and indexing a multi-megabyte master takes over a second of CPU: it runs
    # in a worker thread so the event loop keeps serving other requests meanwhile.
    index = await asyncio.to_thread(_parse_body, res.content, parse, label)
    _cache[key] = (now, index)
    return index


def _parse_body(body: bytes, parse: Callable[[bytes], Any], label: str) -> Any:
    if body[:2] == _GZIP_MAGIC:
        try:
            body = gzip.decompress(body)
        except (OSError, EOFError) as exc:
            raise BrokerError(f"{label}: instrument master is not readable gzip") from exc
    try:
        return parse(body)
    except BrokerError:
        raise
    except (ValueError, TypeError, KeyError, AttributeError) as exc:
        raise BrokerError(f"{label}: instrument master has an unexpected layout") from exc


def decode_json(body: bytes, label: str) -> Any:
    """JSON from a master body; a byte-order mark is tolerated."""
    import json

    try:
        return json.loads(body.decode("utf-8-sig"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise BrokerError(f"{label}: instrument master is not valid JSON") from exc
