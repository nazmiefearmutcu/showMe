"""UN/LOCODE port catalogue reader (offline, user-supplied file).

UN/LOCODE is published by UNECE as CSV code lists. Its redistribution terms could not be
verified for this build, so no copy is bundled. A user places the official CSV at
``<app state>/unlocode_loc.csv`` and the ports view and route destinations use it; without the
file the catalogue reports ``not_installed`` and the ports view falls back to Nominatim.

Only rows with a port function (first character of the Function field is ``1``) are kept, which
is what the VSL ports search and route destinations need. Coordinates are read from the
``DDMM[NS] DDDMM[EW]`` field and are null when absent or unreadable, never zero.
"""

from __future__ import annotations

import csv
import re
import unicodedata
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from showme.app_paths import state_path

FILE_NAME = "unlocode_loc.csv"
_COORD_RE = re.compile(r"^\s*(\d{2})(\d{2})([NS])\s*(\d{3})(\d{2})([EW])\s*$")
_CODE_RE = re.compile(r"^[A-Z]{2}\s?[A-Z0-9]{3}$")
_HEADER_FIRST = "Ch"
MAX_RESULTS = 40


def catalogue_path() -> Path:
    return state_path(FILE_NAME)


def _fold(text: str) -> str:
    """Lower-case and strip diacritics so 'Göteborg' matches 'goteborg'."""
    decomposed = unicodedata.normalize("NFKD", text)
    return "".join(c for c in decomposed if not unicodedata.combining(c)).casefold().strip()


def parse_coordinates(raw: str | None) -> tuple[float, float] | None:
    """Parse UN/LOCODE ``5132N 00430E`` into (lat, lon); None when absent or malformed."""
    if not raw:
        return None
    match = _COORD_RE.match(raw)
    if not match:
        return None
    lat = int(match.group(1)) + int(match.group(2)) / 60
    lon = int(match.group(4)) + int(match.group(5)) / 60
    if match.group(3) == "S":
        lat = -lat
    if match.group(6) == "W":
        lon = -lon
    if abs(lat) > 90 or abs(lon) > 180:
        return None
    return round(lat, 6), round(lon, 6)


def normalise_code(raw: str | None) -> str | None:
    """Canonical five-letter UN/LOCODE (``NLRTM``) from ``NL RTM`` or ``nlrtm``; None otherwise."""
    if not raw:
        return None
    token = raw.strip().upper()
    if not _CODE_RE.match(token):
        return None
    return token.replace(" ", "")


@dataclass
class Catalogue:
    path: Path
    # Every port row (with or without coordinates), used for the count.
    ports: list[dict[str, Any]] = field(default_factory=list)
    # Only ports with coordinates can be pinned or resolved, so only they are indexed below.
    by_code: dict[str, dict[str, Any]] = field(default_factory=dict)
    by_name: dict[str, dict[str, Any]] = field(default_factory=dict)
    indexed: list[tuple[str, dict[str, Any]]] = field(default_factory=list)


_cache: dict[str, Any] = {"key": None, "catalogue": None}
_last_error: str | None = None


def _row_to_port(row: dict[str, str]) -> dict[str, Any] | None:
    country = (row.get("Country") or "").strip().upper()
    location = (row.get("Location") or "").strip().upper()
    function = (row.get("Function") or "").strip()
    if len(country) != 2 or len(location) != 3 or not function.startswith("1"):
        return None
    name = (row.get("Name") or "").strip() or None
    name_plain = (row.get("NameWoDiacritics") or "").strip() or name
    coords = parse_coordinates(row.get("Coordinates"))
    return {
        "locode": f"{country}{location}",
        "name": name,
        "name_plain": name_plain,
        "country": country,
        "subdivision": (row.get("SubDiv") or "").strip() or None,
        "function": function,
        "status": (row.get("Status") or "").strip() or None,
        "lat": coords[0] if coords else None,
        "lon": coords[1] if coords else None,
    }


def load(path: Path | None = None) -> Catalogue | None:
    """Parse the user-supplied CSV once per file version. None when the file does not exist."""
    target = path or catalogue_path()
    if not target.is_file():
        return None
    stat = target.stat()
    key = f"{target}:{stat.st_mtime_ns}:{stat.st_size}"
    if _cache["key"] == key:
        return _cache["catalogue"]
    global _last_error
    try:
        cat = _parse(target)
    except (OSError, UnicodeDecodeError, csv.Error, ValueError) as exc:
        # An unreadable file is reported by status(); it never raises into the handler.
        _last_error = f"{type(exc).__name__}: {exc}"
        _cache.update({"key": key, "catalogue": None})
        return None
    _last_error = None
    _cache.update({"key": key, "catalogue": cat})
    return cat


def _parse(target: Path) -> Catalogue:
    ports: list[dict[str, Any]] = []
    by_code: dict[str, dict[str, Any]] = {}
    by_name: dict[str, dict[str, Any]] = {}
    indexed: list[tuple[str, dict[str, Any]]] = []
    with target.open("r", encoding="utf-8-sig", newline="") as fh:
        reader = csv.reader(fh)
        first = True
        columns = ["Ch", "Country", "Location", "Name", "NameWoDiacritics", "SubDiv",
                   "Function", "Status", "Date", "IATA", "Coordinates", "Remarks"]
        for raw in reader:
            if first:
                first = False
                if raw and raw[0].strip() == _HEADER_FIRST:
                    columns = [c.strip() for c in raw]
                    continue
            row = dict(zip(columns, raw))
            port = _row_to_port(row)
            if port is None:
                continue
            ports.append(port)
            if port["lat"] is None:
                continue
            folded = _fold(port["name_plain"] or "")
            by_code.setdefault(port["locode"], port)
            if folded:
                by_name.setdefault(folded, port)
            indexed.append((folded, port))
    return Catalogue(path=target, ports=ports, by_code=by_code, by_name=by_name, indexed=indexed)


def status(path: Path | None = None) -> dict[str, Any]:
    """Honest availability: the file, its row count, or the reason it is not configured."""
    target = path or catalogue_path()
    if not target.is_file():
        return {
            "status": "not_installed",
            "path": str(target),
            "reason": (
                "UN/LOCODE catalogue not installed. Place the official UNECE LOCODE CSV at "
                f"{target} to search ports by UN/LOCODE; the port search uses OpenStreetMap until then."
            ),
        }
    cat = load(target)
    if cat is None:
        return {
            "status": "unreadable",
            "path": str(target),
            "reason": (
                f"The UN/LOCODE file at {target} could not be read ({_last_error or 'unknown error'}). "
                "The port search uses OpenStreetMap until the file is replaced."
            ),
        }
    return {"status": "configured", "path": str(target), "reason": None, "ports": len(cat.ports)}


def search(query: str, *, limit: int = 15, path: Path | None = None) -> list[dict[str, Any]]:
    """Ports whose code, name or plain name match ``query``; exact code first, then prefix, then contains."""
    cat = load(path)
    if cat is None:
        return []
    needle = _fold(query)
    if not needle:
        return []
    code_needle = normalise_code(query)
    ranked: list[tuple[int, dict[str, Any]]] = []
    # Ports without coordinates are not indexed: they cannot be pinned.
    for plain, port in cat.indexed:
        if code_needle and port["locode"] == code_needle:
            ranked.append((0, port))
            continue
        if plain.startswith(needle):
            ranked.append((1, port))
        elif needle in plain:
            ranked.append((2, port))
    ranked.sort(key=lambda item: (item[0], item[1]["name_plain"] or ""))
    cap = max(1, min(int(limit), MAX_RESULTS))
    return [_public(p) for _, p in ranked[:cap]]


def resolve_destination(text: str | None, *, path: Path | None = None) -> dict[str, Any] | None:
    """Port for a self-reported AIS destination: a UN/LOCODE token first, then an exact name."""
    cat = load(path)
    if cat is None or not text:
        return None
    code = normalise_code(text)
    if code and code in cat.by_code:
        return _public(cat.by_code[code])
    port = cat.by_name.get(_fold(text))
    return _public(port) if port else None


def _public(port: dict[str, Any]) -> dict[str, Any]:
    return {
        "name": port["name"],
        "locode": port["locode"],
        "country": port["country"],
        "subdivision": port["subdivision"],
        "lat": port["lat"],
        "lon": port["lon"],
        "status": port["status"],
    }
