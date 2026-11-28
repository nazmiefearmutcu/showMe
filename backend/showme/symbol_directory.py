"""Listed-company directory: ticker ↔ company name search and validation.

Source: the SEC's public ``company_tickers_exchange.json`` (about ten
thousand US-listed issuers — ticker, registrant name, exchange — ordered by
the SEC roughly by size). It is fetched once, kept in memory, and cached on
disk under ``<app_home>/cache`` for a week; a stale cache is used when the
network is down, and with neither the directory reports itself unavailable
instead of pretending every symbol is unknown.

What it is used for
-------------------
* ``search``          type-ahead for the symbol box (ticker prefix, then
                      company-name words);
* ``resolve_name``    a company name typed in place of a ticker
                      (``apple`` → ``AAPL``), only when the match is exact;
* ``lookup``          "is this a listed ticker?" for the invalid-symbol
                      warning.

What it is NOT: an exhaustive symbol universe. Tickers on non-US venues,
indices, futures, FX and crypto are outside it, so callers must treat a miss
as "not in the US-listed directory", never as "does not exist".
"""
from __future__ import annotations

import json
import logging
import re
import threading
import time
from dataclasses import dataclass
from typing import Any

import requests

from .app_paths import cache_path
from .providers._http import DEFAULT_USER_AGENT

LOG = logging.getLogger("showme.symbol_directory")

SEC_TICKERS_URL = "https://www.sec.gov/files/company_tickers_exchange.json"
CACHE_FILE = "sec_company_tickers_exchange.json"
CACHE_TTL_SECONDS = 7 * 24 * 60 * 60
_FETCH_TIMEOUT_S = 4.0
# After a failed fetch, do not hit the network again for this long.
_RETRY_AFTER_SECONDS = 10 * 60

# Words that carry no identity in a registrant name. Stripped before names
# are compared, so "Apple Inc." is "apple" and "AMAZON COM INC" is "amazon".
_NAME_NOISE = frozenset(
    {
        "inc", "incorporated", "corp", "corporation", "co", "company", "companies",
        "ltd", "limited", "plc", "llc", "lp", "sa", "nv", "ag", "se", "ab", "asa",
        "holdings", "holding", "group", "trust", "the", "com", "and", "of",
        "class", "cl", "common", "stock", "shares", "ordinary", "adr", "ads",
        "de", "new", "a", "b", "c",
    }
)

# Names people type that are not the registrant's legal name.
_NAME_ALIASES: dict[str, str] = {
    "google": "GOOGL",
    "alphabet": "GOOGL",
    "facebook": "META",
    "berkshire": "BRK-B",
    "berkshire hathaway": "BRK-B",
    "jpmorgan": "JPM",
    "jp morgan": "JPM",
    "coca cola": "KO",
    "cocacola": "KO",
}


@dataclass(frozen=True)
class DirectoryEntry:
    """One listed issuer. ``rank`` is its position in the SEC file (0 = first)."""

    ticker: str
    name: str
    exchange: str
    rank: int

    def as_dict(self) -> dict[str, Any]:
        return {
            "symbol": self.ticker,
            "name": self.name,
            "exchange": self.exchange,
            "asset_class": "EQUITY",
        }


def _name_tokens(name: str) -> list[str]:
    return [t for t in re.split(r"[^a-z0-9]+", name.lower()) if t]


def core_name(name: str) -> str:
    """Registrant name reduced to its identifying words (lower case)."""
    tokens = [t for t in _name_tokens(name) if t not in _NAME_NOISE]
    return " ".join(tokens)


def _parse_payload(payload: Any) -> list[DirectoryEntry]:
    """Accept both SEC layouts: ``{fields, data}`` and ``{"0": {...}}``."""
    rows: list[tuple[str, str, str]] = []
    if isinstance(payload, dict) and isinstance(payload.get("data"), list):
        fields = [str(f).lower() for f in payload.get("fields") or []]
        try:
            i_name, i_ticker = fields.index("name"), fields.index("ticker")
        except ValueError:
            return []
        i_exch = fields.index("exchange") if "exchange" in fields else -1
        for row in payload["data"]:
            if not isinstance(row, (list, tuple)) or len(row) <= max(i_name, i_ticker):
                continue
            exchange = row[i_exch] if 0 <= i_exch < len(row) else None
            rows.append((str(row[i_ticker] or ""), str(row[i_name] or ""), str(exchange or "")))
    elif isinstance(payload, dict):
        for item in payload.values():
            if isinstance(item, dict):
                rows.append((str(item.get("ticker") or ""), str(item.get("title") or ""), ""))
    out: list[DirectoryEntry] = []
    seen: set[str] = set()
    for ticker, name, exchange in rows:
        symbol = ticker.strip().upper()
        if not symbol or symbol in seen or not name.strip():
            continue
        seen.add(symbol)
        out.append(DirectoryEntry(symbol, name.strip(), exchange.strip(), len(out)))
    return out


class SymbolDirectory:
    """In-memory directory with a disk cache. Thread-safe."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._entries: list[DirectoryEntry] = []
        self._by_ticker: dict[str, DirectoryEntry] = {}
        self._by_core: dict[str, DirectoryEntry] = {}
        self._loaded_at = 0.0
        self._failed_at = 0.0
        self._source = "none"

    # ---- loading ------------------------------------------------------

    def _install(self, entries: list[DirectoryEntry], source: str) -> None:
        by_core: dict[str, DirectoryEntry] = {}
        for entry in entries:
            core = core_name(entry.name)
            # First (largest) issuer wins a shared core name.
            if core and core not in by_core:
                by_core[core] = entry
        self._entries = entries
        self._by_ticker = {e.ticker: e for e in entries}
        self._by_core = by_core
        self._loaded_at = time.time()
        self._source = source

    def _read_cache(self) -> tuple[list[DirectoryEntry], float]:
        path = cache_path(CACHE_FILE)
        try:
            age = time.time() - path.stat().st_mtime
            payload = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return [], float("inf")
        return _parse_payload(payload), age

    def _fetch(self) -> list[DirectoryEntry]:
        response = requests.get(
            SEC_TICKERS_URL,
            headers={"User-Agent": DEFAULT_USER_AGENT},
            timeout=_FETCH_TIMEOUT_S,
        )
        response.raise_for_status()
        payload = response.json()
        entries = _parse_payload(payload)
        if entries:
            try:
                cache_path(CACHE_FILE).write_text(json.dumps(payload), encoding="utf-8")
            except OSError as exc:  # a read-only cache dir must not break search
                LOG.warning("symbol directory: cache write failed: %r", exc)
        return entries

    def ensure_loaded(self, *, allow_network: bool = True) -> bool:
        """Load the directory if it is not in memory. True when usable."""
        with self._lock:
            if self._entries:
                return True
            cached, age = self._read_cache()
            if cached and age < CACHE_TTL_SECONDS:
                self._install(cached, "cache")
                return True
            recently_failed = time.time() - self._failed_at < _RETRY_AFTER_SECONDS
            if allow_network and not recently_failed:
                try:
                    fetched = self._fetch()
                except Exception as exc:  # noqa: BLE001 — fall back to a stale cache
                    LOG.warning("symbol directory: fetch failed: %r", exc)
                    self._failed_at = time.time()
                    fetched = []
                if fetched:
                    self._install(fetched, "sec")
                    return True
            if cached:
                self._install(cached, "stale-cache")
                return True
            return False

    @property
    def status(self) -> str:
        """``ok`` | ``stale`` | ``unavailable`` — reported to the UI as is."""
        if not self._entries:
            return "unavailable"
        return "stale" if self._source == "stale-cache" else "ok"

    def __len__(self) -> int:
        return len(self._entries)

    # ---- queries ------------------------------------------------------

    def lookup(self, ticker: str | None) -> DirectoryEntry | None:
        """Entry for a ticker; ``BRK.B`` and ``BRK-B`` are the same share class."""
        symbol = str(ticker or "").strip().upper()
        if not symbol:
            return None
        return self._by_ticker.get(symbol) or self._by_ticker.get(symbol.replace(".", "-"))

    def resolve_name(self, text: str | None) -> DirectoryEntry | None:
        """Company a NAME refers to — only on an exact match of the core name.

        ``apple`` matches "Apple Inc."; ``app`` matches nothing (a prefix is
        a search, not an answer). A name shared by several issuers resolves
        to the first one the SEC lists.
        """
        raw = str(text or "").strip().lower()
        if not raw:
            return None
        key = " ".join(_name_tokens(raw))
        alias = _NAME_ALIASES.get(key)
        if alias:
            return self.lookup(alias)
        core = core_name(raw)
        if not core:
            return None
        return self._by_core.get(core)

    def search(self, text: str | None, limit: int = 8) -> list[DirectoryEntry]:
        """Type-ahead matches, best first.

        Order: the exact ticker; then ticker-prefix and name-prefix matches
        (tickers lead for one or two characters, names lead from three);
        then companies with a later word starting with the text. Inside each
        group the SEC's own order (size) decides.
        """
        query = str(text or "").strip()
        if not query or limit <= 0:
            return []
        upper = query.upper()
        words = " ".join(_name_tokens(query))
        exact: list[DirectoryEntry] = []
        ticker_prefix: list[DirectoryEntry] = []
        name_prefix: list[DirectoryEntry] = []
        word_prefix: list[DirectoryEntry] = []
        alias = _NAME_ALIASES.get(words)
        if alias and (hit := self.lookup(alias)) is not None:
            exact.append(hit)
        for entry in self._entries:
            if entry.ticker == upper:
                exact.append(entry)
                continue
            if entry.ticker.startswith(upper):
                ticker_prefix.append(entry)
                continue
            if not words:
                continue
            core = core_name(entry.name)
            if core.startswith(words):
                name_prefix.append(entry)
            elif len(words) >= 3 and f" {words}" in f" {core}":
                word_prefix.append(entry)
        # One or two characters read as the start of a ticker; anything
        # longer reads as the start of a name. The leading group is capped so
        # the other kind of match is never starved off the list.
        first, second = (
            (ticker_prefix, name_prefix) if len(query) <= 2 else (name_prefix, ticker_prefix)
        )
        head = first[: max(1, limit - 2)] if second else first
        out: list[DirectoryEntry] = []
        seen: set[str] = set()
        for group in (exact, head, second, first, word_prefix):
            for entry in group:
                if entry.ticker in seen:
                    continue
                seen.add(entry.ticker)
                out.append(entry)
                if len(out) >= limit:
                    return out
        return out


_DIRECTORY = SymbolDirectory()


def get_directory() -> SymbolDirectory:
    """Process-wide directory instance."""
    return _DIRECTORY


__all__ = [
    "CACHE_FILE",
    "DirectoryEntry",
    "SEC_TICKERS_URL",
    "SymbolDirectory",
    "core_name",
    "get_directory",
]
