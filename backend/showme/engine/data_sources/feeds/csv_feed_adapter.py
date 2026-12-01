"""CSV / JSON feed adapter: a user-supplied http(s) URL or local file, parsed like a paste.

DATA PIPELINE:
    Source: the URL or file path the user gives. No key is read or sent.
    Parsing is the same as the CONX paste path (``parse_sample``): JSON, or CSV with a
    header row. A cell that is empty stays None.

Limits: the body is capped at MAX_FEED_BYTES, a local file must end in .csv, .json or
.txt, and only http and https URLs are fetched. A file is read, never executed.

Honesty: a URL fetched in this call is ``data_mode`` ``live``; a local file is
``reference`` because it is a snapshot on disk and says nothing about the present.
"""

from __future__ import annotations

import asyncio
import ipaddress
import socket
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urljoin, urlsplit

import httpx

from showme.engine.core.base_data_source import BaseDataSource, DataKind, DataRequest
from showme.engine.data_sources import connector_state

MAX_FEED_BYTES = 2_000_000
MAX_ROWS = 5000
ALLOWED_SUFFIXES = (".csv", ".json", ".txt")
_TIMEOUT_S = 10.0
NAME = "csv_feed"


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _rows_of(parsed: Any) -> list[dict[str, Any]]:
    """Row dicts from a parsed sample. A JSON object is one row; a list keeps its dict items.

    An empty cell is a missing value, so it becomes None (a CSV "BBB," is not a blank string).
    """
    if isinstance(parsed, list):
        raw = [r if isinstance(r, dict) else {"value": r} for r in parsed]
    elif isinstance(parsed, dict):
        raw = [parsed]
    else:
        raw = [{"value": parsed}]
    return [{k: (None if v == "" else v) for k, v in row.items()} for row in raw]


def _columns(rows: list[dict[str, Any]]) -> list[str]:
    cols: list[str] = []
    for row in rows:
        for key in row:
            if key not in cols:
                cols.append(str(key))
    return cols[:40]


def parse_feed_text(text: str, *, source: str, kind: str, data_mode: str) -> dict[str, Any]:
    """Parse the body of a feed. A parse failure is a status naming the reason, never rows."""
    from showme.engine.data_sources import connector_catalog as cc

    try:
        parsed = cc.parse_sample(text)
    except (ValueError, TypeError) as exc:
        return {"status": "input_error", "reason": str(exc)[:300], "source": source, "kind": kind,
                "rows": [], "columns": [], "row_count": 0, "data_mode": None, "as_of": _now()}
    except Exception as exc:  # noqa: BLE001 - a malformed JSON body is an input problem, not a crash
        return {"status": "input_error", "reason": f"The feed is not readable: {type(exc).__name__}.",
                "source": source, "kind": kind, "rows": [], "columns": [], "row_count": 0,
                "data_mode": None, "as_of": _now()}
    rows = _rows_of(parsed)
    if not rows:
        return {"status": "empty", "reason": "The feed has no rows.", "source": source, "kind": kind,
                "rows": [], "columns": [], "row_count": 0, "data_mode": data_mode, "as_of": _now()}
    kept = rows[:MAX_ROWS]
    return {"status": "ok", "source": source, "kind": kind, "rows": kept, "columns": _columns(kept),
            "row_count": len(rows), "rows_truncated": len(rows) > MAX_ROWS, "data_mode": data_mode,
            "as_of": _now()}


def _local_path(source: str) -> Path:
    path = Path(source).expanduser()
    if not path.is_file():
        raise FileNotFoundError(str(path))
    if path.suffix.lower() not in ALLOWED_SUFFIXES:
        raise ValueError(f"Only {', '.join(ALLOWED_SUFFIXES)} files can be read as a feed.")
    if path.stat().st_size > MAX_FEED_BYTES:
        raise ValueError(f"The file is larger than {MAX_FEED_BYTES:,} bytes.")
    return path


async def load_feed(source: str, *, client: httpx.AsyncClient | None = None) -> dict[str, Any]:
    """Load one feed from an http(s) URL or a local file. Never raises for a bad input."""
    target = (source or "").strip()
    if not target:
        return {"status": "input_error", "reason": "Give a URL or a file path.", "rows": [], "columns": [],
                "row_count": 0, "source": target, "kind": None, "data_mode": None, "as_of": _now()}
    if target.lower().startswith(("http://", "https://")):
        return await _load_url(target, client=client)
    try:
        path = _local_path(target)
        text = path.read_text(encoding="utf-8-sig")
    except FileNotFoundError:
        return {"status": "input_error", "reason": "No file has this path.", "rows": [], "columns": [],
                "row_count": 0, "source": target, "kind": "file", "data_mode": None, "as_of": _now()}
    except (ValueError, UnicodeDecodeError) as exc:
        return {"status": "input_error", "reason": str(exc)[:300] or "The file cannot be read as UTF-8 text.",
                "rows": [], "columns": [], "row_count": 0, "source": target, "kind": "file",
                "data_mode": None, "as_of": _now()}
    except OSError as exc:
        return {"status": "input_error", "reason": f"The file cannot be opened: {type(exc).__name__}.",
                "rows": [], "columns": [], "row_count": 0, "source": target, "kind": "file",
                "data_mode": None, "as_of": _now()}
    return parse_feed_text(text, source=str(path), kind="file", data_mode="reference")


MAX_REDIRECTS = 5
_LOCAL_REFUSAL = "Local network addresses are not fetched."


def resolve_host(host: str) -> list[str]:
    """Every address a host name resolves to. Tests replace this, so no test touches DNS."""
    return [str(info[4][0]) for info in socket.getaddrinfo(host, None, type=socket.SOCK_STREAM)]


def _address_refusal(addr: str) -> str | None:
    """A resolved or literal address must be a public unicast address, or the fetch is refused."""
    try:
        ip = ipaddress.ip_address(addr.split("%", 1)[0])
    except ValueError:
        return "The address is not recognised."
    mapped = getattr(ip, "ipv4_mapped", None)  # ::ffff:a.b.c.d is judged by its IPv4 part
    ip = mapped or ip
    if not ip.is_global or ip.is_multicast:
        return _LOCAL_REFUSAL
    return None


def private_host_reason(url: str) -> str | None:
    """Literal checks, no DNS: the scheme, a host name, localhost names and every IP spelling.

    ``inet_aton`` accepts the legacy forms (127.1, 0x7f000001, 2130706433) that ``ipaddress``
    refuses, so none of them can slip past as a "name". Names are checked by ``check_url``.
    """
    parts = urlsplit(url)
    if parts.scheme.lower() not in ("http", "https"):
        return "Only http and https addresses are fetched."
    host = (parts.hostname or "").strip().lower().rstrip(".")
    if not host:
        return "The URL has no host name."
    if host == "localhost" or host.endswith((".localhost", ".local", ".internal")):
        return _LOCAL_REFUSAL
    try:
        return _address_refusal(str(ipaddress.ip_address(host)))
    except ValueError:
        pass
    try:
        packed = socket.inet_aton(host)
    except (OSError, ValueError):
        return None
    return _address_refusal(socket.inet_ntoa(packed))


async def check_url(url: str) -> str | None:
    """Why a URL must not be fetched, or None. Names are resolved and every address must be public."""
    literal = private_host_reason(url)
    if literal is not None:
        return literal
    host = (urlsplit(url).hostname or "").strip().rstrip(".")
    try:
        addresses = await asyncio.to_thread(resolve_host, host)
    except (OSError, UnicodeError):
        return "The host name does not resolve."
    if not addresses:
        return "The host name does not resolve."
    for addr in addresses:
        refusal = _address_refusal(addr)
        if refusal is not None:
            return refusal
    return None


def _failed(url: str, reason: str, status: str = "input_error") -> dict[str, Any]:
    return {"status": status, "reason": reason, "rows": [], "columns": [], "row_count": 0,
            "source": url, "kind": "url", "data_mode": None, "as_of": _now()}


async def _read_capped(response: httpx.Response) -> bytes | None:
    """The whole body, or None once it passes MAX_FEED_BYTES (reading stops at the cap)."""
    body = bytearray()
    async for chunk in response.aiter_bytes():
        body.extend(chunk)
        if len(body) > MAX_FEED_BYTES:
            return None
    return bytes(body)


def _decode(body: bytes, encoding: str | None) -> str:
    try:
        return body.decode(encoding or "utf-8", errors="replace")
    except LookupError:  # an unknown charset name in the header reads as UTF-8
        return body.decode("utf-8", errors="replace")


async def _load_url(url: str, *, client: httpx.AsyncClient | None) -> dict[str, Any]:
    """Fetch a feed. Redirects are followed by hand so every hop is checked before it is requested."""
    owned = client is None
    http = client or httpx.AsyncClient(follow_redirects=False, timeout=_TIMEOUT_S,
                                       headers={"User-Agent": "showMe-connectors/1.0"})
    response: httpx.Response | None = None
    try:
        current = url
        for _hop in range(MAX_REDIRECTS + 1):
            refusal = await check_url(current)
            if refusal is not None:
                return _failed(url, refusal if current == url else f"Redirected to a refused address. {refusal}")
            if response is not None:
                await response.aclose()  # the previous hop is a redirect; its body is not read
                response = None
            try:
                # Streamed, so the size cap below stops the download instead of buffering it whole.
                response = await http.send(http.build_request("GET", current), stream=True)
            except httpx.HTTPError as exc:
                message = f"The feed is unreachable: {type(exc).__name__}."
                connector_state.record_failure(NAME, message)
                return _failed(url, message, status="provider_unavailable")
            location = response.headers.get("location")
            if 300 <= response.status_code < 400 and location:
                current = urljoin(current, location)
                continue
            break
        else:
            return _failed(url, f"More than {MAX_REDIRECTS} redirects; the feed was not read.")
        assert response is not None  # the loop sends at least once
        if response.status_code >= 400:
            message = f"HTTP {response.status_code} from the feed."
            connector_state.record_failure(NAME, message)
            return {**_failed(url, message, status="provider_unavailable"), "http_status": response.status_code}
        body = await _read_capped(response)
        if body is None:
            message = f"The feed is larger than {MAX_FEED_BYTES:,} bytes."
            connector_state.record_failure(NAME, message)
            return _failed(url, message)
        text = _decode(body, response.encoding)
    finally:
        if response is not None:
            await response.aclose()
        if owned:
            await http.aclose()
    result = parse_feed_text(text, source=url, kind="url", data_mode="live")
    if result["status"] == "ok":
        connector_state.record_success(NAME)
    else:
        connector_state.record_failure(NAME, result.get("reason") or "The feed did not parse.")
    return result


class CsvFeedAdapter(BaseDataSource):
    name = NAME
    supported_kinds = (DataKind.OTHER,)
    rate_limit_rps = 1.0
    requires_api_key = False

    async def fetch(self, request: DataRequest) -> Any:
        source = (request.extra or {}).get("source") or (request.symbols[0] if request.symbols else "")
        return await load_feed(str(source))


__all__ = ["CsvFeedAdapter", "load_feed", "parse_feed_text", "MAX_FEED_BYTES"]
