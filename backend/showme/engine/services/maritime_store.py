"""Local AIS store: every position and static record received is kept under the app state dir.

Positions are what makes tracking, area search and routes free after the first snapshot.
The store keeps ``RETENTION_DAYS`` of positions and prunes older rows on write. Pass a
path to ``connect`` in tests so nothing touches the real state directory.
"""

from __future__ import annotations

import sqlite3
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Iterable

from showme.app_paths import state_path

RETENTION_DAYS = 14
RECENT_HOURS = 2

_SCHEMA = """
CREATE TABLE IF NOT EXISTS positions (
    mmsi INTEGER NOT NULL,
    ts TEXT NOT NULL,
    lat REAL NOT NULL,
    lon REAL NOT NULL,
    sog REAL,
    cog REAL,
    heading REAL,
    PRIMARY KEY (mmsi, ts)
);
CREATE INDEX IF NOT EXISTS positions_ts ON positions (ts);
CREATE TABLE IF NOT EXISTS vessels (
    mmsi INTEGER PRIMARY KEY,
    imo INTEGER,
    name TEXT,
    destination TEXT,
    ship_type INTEGER,
    updated TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS vessels_imo ON vessels (imo);
"""


def default_path() -> Path:
    return state_path("maritime_ais.sqlite3")


def connect(path: str | Path | None = None) -> sqlite3.Connection:
    conn = sqlite3.connect(str(path or default_path()), timeout=10)
    conn.row_factory = sqlite3.Row
    conn.executescript(_SCHEMA)
    return conn


def utc_iso(now: datetime | None = None) -> str:
    return (now or datetime.now(timezone.utc)).astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def write_snapshot(
    conn: sqlite3.Connection,
    positions: Iterable[dict[str, Any]],
    statics: Iterable[dict[str, Any]],
    *,
    now: datetime | None = None,
) -> dict[str, int]:
    stamp = utc_iso(now)
    pos_rows = [
        (p["mmsi"], p["ts"], p["lat"], p["lon"], p.get("sog"), p.get("cog"), p.get("heading"))
        for p in positions
    ]
    conn.executemany(
        "INSERT OR REPLACE INTO positions (mmsi, ts, lat, lon, sog, cog, heading) VALUES (?, ?, ?, ?, ?, ?, ?)",
        pos_rows,
    )
    static_count = 0
    for s in statics:
        # A later static message only overwrites fields it carries; unknown stays unknown.
        conn.execute(
            """
            INSERT INTO vessels (mmsi, imo, name, destination, ship_type, updated)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(mmsi) DO UPDATE SET
                imo = COALESCE(excluded.imo, vessels.imo),
                name = COALESCE(excluded.name, vessels.name),
                destination = COALESCE(excluded.destination, vessels.destination),
                ship_type = COALESCE(excluded.ship_type, vessels.ship_type),
                updated = excluded.updated
            """,
            (s["mmsi"], s.get("imo"), s.get("name"), s.get("destination"), s.get("ship_type"), stamp),
        )
        static_count += 1
    conn.commit()
    cutoff = utc_iso((now or datetime.now(timezone.utc)) - timedelta(days=RETENTION_DAYS))
    conn.execute("DELETE FROM positions WHERE ts < ?", (cutoff,))
    conn.commit()
    return {"positions": len(pos_rows), "statics": static_count}


def _recent_cutoff(now: datetime | None, hours: float) -> str:
    return utc_iso((now or datetime.now(timezone.utc)) - timedelta(hours=hours))


def latest_positions(conn: sqlite3.Connection, *, now: datetime | None = None, hours: float = RECENT_HOURS,
                     limit: int = 5000,
                     box: tuple[float, float, float, float] | None = None) -> list[dict[str, Any]]:
    """Latest position per vessel seen in the recent window, joined with static data.

    ``box`` (lat_min, lon_min, lat_max, lon_max) keeps vessels whose latest position is inside it.
    The filter runs in SQL before ``limit`` is applied, so a busy store cannot push area vessels
    out of the result. A box with lon_min greater than lon_max wraps the antimeridian.
    """
    box_sql, box_params = _box_clause(box)
    rows = conn.execute(
        f"""
        SELECT p.mmsi, p.ts, p.lat, p.lon, p.sog, p.cog, p.heading,
               v.imo, v.name, v.destination, v.ship_type
        FROM positions p
        JOIN (SELECT mmsi, MAX(ts) AS ts FROM positions WHERE ts >= ? GROUP BY mmsi) m
          ON p.mmsi = m.mmsi AND p.ts = m.ts
        LEFT JOIN vessels v ON v.mmsi = p.mmsi
        WHERE 1 = 1{box_sql}
        ORDER BY p.ts DESC
        LIMIT ?
        """,
        (_recent_cutoff(now, hours), *box_params, int(limit)),
    ).fetchall()
    return [dict(r) for r in rows]


def _box_clause(box: tuple[float, float, float, float] | None) -> tuple[str, list[float]]:
    """SQL fragment and parameters for a lat/lon box (constant SQL text; values are bound)."""
    if box is None:
        return "", []
    lat_min, lon_min, lat_max, lon_max = box
    if lon_min <= lon_max:
        return " AND p.lat BETWEEN ? AND ? AND p.lon BETWEEN ? AND ?", [lat_min, lat_max, lon_min, lon_max]
    return " AND p.lat BETWEEN ? AND ? AND (p.lon >= ? OR p.lon <= ?)", [lat_min, lat_max, lon_min, lon_max]


def find_vessels(conn: sqlite3.Connection, *, imos: list[str], mmsis: list[str]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    if imos:
        marks = ",".join("?" for _ in imos)
        out += [dict(r) for r in conn.execute(
            f"SELECT mmsi, imo, name, destination, ship_type, updated FROM vessels WHERE imo IN ({marks})",
            [int(i) for i in imos],
        ).fetchall()]
    if mmsis:
        marks = ",".join("?" for _ in mmsis)
        out += [dict(r) for r in conn.execute(
            f"SELECT mmsi, imo, name, destination, ship_type, updated FROM vessels WHERE mmsi IN ({marks})",
            [int(m) for m in mmsis],
        ).fetchall()]
    seen: set[int] = set()
    unique: list[dict[str, Any]] = []
    for row in out:
        if row["mmsi"] not in seen:
            seen.add(row["mmsi"])
            unique.append(row)
    return unique


def latest_for_mmsi(conn: sqlite3.Connection, mmsi: int) -> dict[str, Any] | None:
    row = conn.execute(
        "SELECT mmsi, ts, lat, lon, sog, cog, heading FROM positions WHERE mmsi = ? ORDER BY ts DESC LIMIT 1",
        (int(mmsi),),
    ).fetchone()
    return dict(row) if row else None


def track(conn: sqlite3.Connection, mmsi: int, *, limit: int = 500) -> list[dict[str, Any]]:
    """Locally recorded positions for one vessel, oldest first. History starts at the first recorded fix."""
    rows = conn.execute(
        "SELECT ts, lat, lon, sog, cog, heading FROM positions WHERE mmsi = ? ORDER BY ts DESC LIMIT ?",
        (int(mmsi), int(limit)),
    ).fetchall()
    return [dict(r) for r in reversed(rows)]


def newest_position_ts(conn: sqlite3.Connection) -> str | None:
    """Timestamp of the newest stored position across all vessels; None when the store is empty."""
    row = conn.execute("SELECT MAX(ts) AS ts FROM positions").fetchone()
    return row["ts"] if row and row["ts"] else None


def first_recorded_ts(conn: sqlite3.Connection, mmsi: int) -> str | None:
    row = conn.execute("SELECT MIN(ts) AS ts FROM positions WHERE mmsi = ?", (int(mmsi),)).fetchone()
    return row["ts"] if row and row["ts"] else None


def stats(conn: sqlite3.Connection) -> dict[str, Any]:
    """Record counts and the newest stamps kept locally. Counts are exact; a stamp is None when empty."""
    positions = conn.execute("SELECT COUNT(*) AS n FROM positions").fetchone()["n"]
    vessels = conn.execute("SELECT COUNT(*) AS n FROM vessels").fetchone()["n"]
    static_row = conn.execute("SELECT MAX(updated) AS ts FROM vessels").fetchone()
    return {
        "positions_stored": int(positions),
        "vessels_stored": int(vessels),
        "newest_position_utc": newest_position_ts(conn),
        "newest_static_utc": static_row["ts"] if static_row and static_row["ts"] else None,
    }
