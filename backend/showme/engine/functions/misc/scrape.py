"""SCRAPE: user-supplied URL to a table (HTML table, JSON, CSV or RSS/Atom).

The user types an http or https URL. The backend fetches it once with a timeout and
a byte cap, then parses the body. Nothing is refreshed automatically, nothing is
sent to a third party, and no key is used. A host that resolves to a loopback,
private, link-local or otherwise reserved address is refused before any request,
so a pasted URL cannot reach services on the user's machine or LAN.

Every failure is a plain status (fetch_failed, rejected, unsupported, empty), never a
synthetic table.
"""

from __future__ import annotations

import asyncio
import csv
import io
import ipaddress
import json
import socket
from datetime import datetime, timezone
from html.parser import HTMLParser
from typing import Any
from urllib.parse import urlsplit
from xml.etree import ElementTree as ET

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument

MAX_BYTES = 2_000_000
MAX_TIMEOUT_S = 10.0
DEFAULT_TIMEOUT_S = 8.0
MAX_ROWS = 200
MAX_TABLES = 20
FORMATS = ("auto", "html", "json", "csv", "rss")
_ATOM_NS = "{http://www.w3.org/2005/Atom}"
_BLOCKED_HOSTNAMES = {"localhost", "localhost.localdomain"}
_BLOCKED_SUFFIXES = (".localhost", ".local", ".internal", ".lan", ".home.arpa")


class RejectedUrl(ValueError):
    """The URL is not allowed to be fetched (scheme, host or address)."""


def _is_reserved_address(addr: ipaddress._BaseAddress) -> bool:
    # ::ffff:127.0.0.1 and friends reach the IPv4 host, so judge the embedded address.
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        addr = addr.ipv4_mapped
    return (
        addr.is_loopback
        or addr.is_private
        or addr.is_link_local
        or addr.is_multicast
        or addr.is_reserved
        or addr.is_unspecified
    )


async def _resolve_host(host: str) -> list[str]:
    """Addresses the host resolves to. Patched in tests; never called there for real."""
    loop = asyncio.get_running_loop()
    infos = await loop.getaddrinfo(host, None, type=socket.SOCK_STREAM)
    return [str(info[4][0]) for info in infos]


async def check_url(url: str) -> str:
    """Return the normalised URL, or raise RejectedUrl with the reason."""
    text = (url or "").strip()
    if not text:
        raise RejectedUrl("Enter a URL to read.")
    parts = urlsplit(text)
    if parts.scheme not in ("http", "https"):
        raise RejectedUrl("Only http and https URLs can be read.")
    host = (parts.hostname or "").strip().lower().rstrip(".")
    if not host:
        raise RejectedUrl("The URL has no host name.")
    if host in _BLOCKED_HOSTNAMES or host.endswith(_BLOCKED_SUFFIXES):
        raise RejectedUrl("Local and private host names are not read.")
    try:
        literal = ipaddress.ip_address(host)
    except ValueError:
        literal = None
    if literal is not None:
        if _is_reserved_address(literal):
            raise RejectedUrl("Private, loopback and reserved addresses are not read.")
        return text
    try:
        addresses = await _resolve_host(host)
    except OSError as e:
        raise RejectedUrl(f"Host name did not resolve: {e.strerror or type(e).__name__}") from e
    for raw in addresses:
        try:
            addr = ipaddress.ip_address(raw.split("%")[0])
        except ValueError:
            continue
        if _is_reserved_address(addr):
            raise RejectedUrl("That host name points to a private or reserved address.")
    return text


class _TableParser(HTMLParser):
    """Collects every <table> as a list of rows of cell text. Stdlib only."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.tables: list[list[list[str]]] = []
        self._table_depth = 0
        # Whether the top-level table being read is kept (tables past MAX_TABLES are not).
        self._keeping = False
        self._row: list[str] | None = None
        self._cell: list[str] | None = None

    def _close_cell(self) -> None:
        # HTML lets </td> and </tr> be omitted, so a new cell or row closes the open one.
        if self._cell is not None and self._row is not None:
            self._row.append(" ".join("".join(self._cell).split()))
        self._cell = None

    def _close_row(self) -> None:
        self._close_cell()
        if self._row is not None and self._keeping and self._row:
            self.tables[-1].append(self._row)
        self._row = None

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        del attrs
        if tag == "table":
            self._table_depth += 1
            if self._table_depth == 1:
                self._keeping = len(self.tables) < MAX_TABLES
                if self._keeping:
                    self.tables.append([])
        elif self._table_depth == 1 and tag == "tr":
            self._close_row()
            self._row = []
        elif self._table_depth == 1 and tag in ("td", "th"):
            if self._row is None:
                self._row = []
            self._close_cell()
            self._cell = []

    def handle_endtag(self, tag: str) -> None:
        if tag == "table":
            if self._table_depth == 1:
                self._close_row()
            if self._table_depth:
                self._table_depth -= 1
        elif self._table_depth == 1 and tag in ("td", "th"):
            self._close_cell()
        elif self._table_depth == 1 and tag == "tr":
            self._close_row()

    def handle_data(self, data: str) -> None:
        if self._cell is not None:
            self._cell.append(data)


def _rows_from_json(payload: Any) -> tuple[list[str], list[dict[str, Any]]] | None:
    rows: Any = payload
    if isinstance(payload, dict):
        list_values = [v for v in payload.values() if isinstance(v, list)]
        if len(list_values) != 1:
            return None
        rows = list_values[0]
    if not isinstance(rows, list) or not rows or not all(isinstance(r, dict) for r in rows):
        return None
    columns: list[str] = []
    for r in rows[:MAX_ROWS]:
        for k in r:
            if k not in columns:
                columns.append(str(k))
    clipped = [{c: r.get(c) for c in columns} for r in rows[:MAX_ROWS]]
    return columns, clipped


def _rows_from_csv(text: str) -> tuple[list[str], list[dict[str, Any]]] | None:
    body = text.lstrip("﻿")
    # The delimiter is the candidate that occurs most often in the header line.
    header_line = body.split("\n", 1)[0]
    delimiter = max(",;\t|", key=header_line.count)
    if header_line.count(delimiter) == 0:
        delimiter = ","
    reader = csv.reader(io.StringIO(body), delimiter=delimiter)
    table = [row for row in reader if any(cell.strip() for cell in row)]
    if len(table) < 2:
        return None
    columns = [c.strip() or f"col{i + 1}" for i, c in enumerate(table[0])]
    body = table[1 : MAX_ROWS + 1]
    rows = [{c: (r[i].strip() if i < len(r) else None) for i, c in enumerate(columns)} for r in body]
    return columns, rows


def _rows_from_feed(text: str) -> tuple[list[str], list[dict[str, Any]]] | None:
    root = ET.fromstring(text)  # stdlib expat; the byte cap bounds the input
    items = root.findall(".//item") or root.findall(f".//{_ATOM_NS}entry")
    if not items:
        return None
    columns = ["title", "link", "published"]
    rows: list[dict[str, Any]] = []
    for item in items[:MAX_ROWS]:
        title = item.findtext("title") or item.findtext(f"{_ATOM_NS}title")
        link = item.findtext("link") or item.findtext(f"{_ATOM_NS}link")
        if not link:
            el = item.find(f"{_ATOM_NS}link")
            link = el.get("href") if el is not None else None
        published = (
            item.findtext("pubDate")
            or item.findtext(f"{_ATOM_NS}published")
            or item.findtext(f"{_ATOM_NS}updated")
        )
        rows.append({
            "title": (title or "").strip() or None,
            "link": (link or "").strip() or None,
            "published": (published or "").strip() or None,
        })
    return columns, rows


def _detect_format(requested: str, content_type: str, text: str) -> str:
    if requested != "auto":
        return requested
    head = text.lstrip()[:200].lower()
    ctype = content_type.lower()
    if "json" in ctype or head.startswith(("{", "[")):
        return "json"
    if "rss" in ctype or "atom" in ctype or (head.startswith("<?xml") and ("<rss" in head or "<feed" in head)):
        return "rss"
    if "csv" in ctype or "tab-separated" in ctype:
        return "csv"
    if head.startswith("<") or "html" in ctype:
        return "html"
    return "csv"


def parse_body(text: str, fmt: str, table_index: int) -> tuple[str, list[str], list[dict[str, Any]], int, str | None]:
    """Return (format, columns, rows, table_count, reason). Reason is set when no table found."""
    if fmt == "json":
        try:
            payload = json.loads(text)
        except json.JSONDecodeError as e:
            return fmt, [], [], 0, f"JSON did not parse: {e.msg}"
        shaped = _rows_from_json(payload)
        if shaped is None:
            return fmt, [], [], 0, "JSON is not a list of objects or a single list of objects."
        return fmt, shaped[0], shaped[1], 1, None
    if fmt == "csv":
        shaped = _rows_from_csv(text)
        if shaped is None:
            return fmt, [], [], 0, "CSV has no header row and at least one data row."
        return fmt, shaped[0], shaped[1], 1, None
    if fmt == "rss":
        try:
            shaped = _rows_from_feed(text)
        except ET.ParseError as e:
            return fmt, [], [], 0, f"Feed XML did not parse: {e}"
        if shaped is None:
            return fmt, [], [], 0, "No RSS item or Atom entry elements were found."
        return fmt, shaped[0], shaped[1], 1, None
    parser = _TableParser()
    parser.feed(text)
    tables = [t for t in parser.tables if t]
    if not tables:
        return "html", [], [], 0, "No HTML table with rows was found on this page."
    if table_index >= len(tables):
        return "html", [], [], len(tables), f"Table {table_index} does not exist; the page has {len(tables)} table(s)."
    chosen = tables[table_index]
    width = max(len(r) for r in chosen)
    header_row = chosen[0]
    has_header = all(cell for cell in header_row) and len(chosen) > 1
    columns = header_row if has_header else [f"col{i + 1}" for i in range(width)]
    body = chosen[1:] if has_header else chosen
    columns = [c or f"col{i + 1}" for i, c in enumerate(columns)] + [
        f"col{i + 1}" for i in range(len(columns), width)
    ]
    rows = [
        {c: (r[i] if i < len(r) else None) for i, c in enumerate(columns)}
        for r in body[:MAX_ROWS]
    ]
    return "html", columns, rows, len(tables), None


async def _fetch(client: Any, url: str, timeout: float) -> tuple[int, str, str, bool]:
    """(status, content_type, text, truncated), reading at most MAX_BYTES.

    Redirects are not followed: a redirect target would bypass the address check
    made on the URL the user typed, so the status is reported instead.
    """
    headers = {"Accept": "text/html,application/json,text/csv,application/rss+xml,*/*;q=0.5"}
    async with client.stream("GET", url, timeout=timeout, headers=headers, follow_redirects=False) as response:
        status = int(response.status_code)
        ctype = str(response.headers.get("content-type", ""))
        if status >= 400 or 300 <= status < 400:
            return status, ctype, "", False
        buf = bytearray()
        truncated = False
        async for chunk in response.aiter_bytes():
            buf.extend(chunk)
            if len(buf) > MAX_BYTES:
                del buf[MAX_BYTES:]
                truncated = True
                break
        encoding = response.encoding or "utf-8"
        return status, ctype, bytes(buf).decode(encoding, errors="replace"), truncated


def _envelope(url: str, status: str, **fields: Any) -> dict[str, Any]:
    return {"status": status, "source_url": url, **fields}


@FunctionRegistry.register
class SCRAPEFunction(BaseFunction):
    code = "SCRAPE"
    name = "Web Table Scraper"
    category = "misc"
    description = "Table from a user-supplied http(s) URL: HTML table, JSON, CSV or RSS/Atom."

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        url = str(params.get("url") or "").strip()
        fmt = str(params.get("format") or "auto").strip().lower()
        if fmt not in FORMATS:
            fmt = "auto"
        try:
            table_index = max(0, min(int(params.get("table_index") or 0), MAX_TABLES - 1))
        except (TypeError, ValueError):
            table_index = 0
        try:
            timeout = max(1.0, min(float(params.get("timeout") or DEFAULT_TIMEOUT_S), MAX_TIMEOUT_S))
        except (TypeError, ValueError):
            timeout = DEFAULT_TIMEOUT_S
        as_of = datetime.now(timezone.utc).isoformat()

        try:
            checked = await check_url(url)
        except RejectedUrl as e:
            return self._result(url, _envelope(url, "rejected", reason=str(e), as_of=as_of), warn=str(e))

        from showme.providers._http import get_client

        try:
            client = await get_client()
            # The whole read (headers and body) is capped, not just each socket wait.
            status_code, ctype, text, truncated = await asyncio.wait_for(
                _fetch(client, checked, timeout), timeout=timeout
            )
        except TimeoutError:
            return self._result(
                url,
                _envelope(url, "fetch_failed", reason=f"The site did not answer within {timeout:g} s.", as_of=as_of),
                warn="The page timed out.",
            )
        except Exception as e:  # noqa: BLE001 - any transport failure is reported as such
            reason = str(e) or type(e).__name__
            return self._result(
                url,
                _envelope(url, "fetch_failed", reason=f"Request failed: {reason}", as_of=as_of),
                warn="The page could not be fetched.",
            )
        if 300 <= status_code < 400:
            reason = f"The site redirected (HTTP {status_code}). Paste the final address instead."
            return self._result(
                url,
                _envelope(url, "fetch_failed", reason=reason, http_status=status_code, as_of=as_of),
                warn=reason,
            )
        if status_code >= 400:
            reason = f"The site answered HTTP {status_code}."
            return self._result(url, _envelope(url, "fetch_failed", reason=reason, http_status=status_code, as_of=as_of), warn=reason)

        detected = _detect_format(fmt, ctype, text)
        try:
            out_fmt, columns, rows, table_count, reason = parse_body(text, detected, table_index)
        except Exception as e:  # noqa: BLE001 - malformed input is an honest unsupported state
            out_fmt, columns, rows, table_count = detected, [], [], 0
            reason = f"Could not parse the body: {str(e) or type(e).__name__}"
        if reason is not None:
            if truncated:
                reason = f"{reason} The page was cut at 2 MB, so the content may be incomplete."
            return self._result(
                url,
                _envelope(url, "unsupported" if table_count == 0 else "empty", format=out_fmt,
                          reason=reason, table_count=table_count, truncated=truncated, as_of=as_of),
                warn=reason,
            )
        return self._result(
            url,
            _envelope(
                url,
                "ok",
                format=out_fmt,
                columns=columns,
                rows=rows,
                row_count=len(rows),
                table_count=table_count,
                table_index=table_index,
                truncated=truncated,
                as_of=as_of,
            ),
            warn=None,
        )

    def _result(self, url: str, data: dict[str, Any], warn: str | None) -> FunctionResult:
        host = urlsplit(url).hostname if url else None
        return FunctionResult(
            code=self.code,
            instrument=None,
            data=data,
            sources=[f"user_url:{host}"] if host else ["user_url"],
            warnings=[warn] if warn else [],
            metadata={"as_of": data.get("as_of"), "max_bytes": MAX_BYTES},
        )
