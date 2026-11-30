"""Statistics Canada vector finder: search a table's dimension members, then resolve vectors.

A Statistics Canada table (for example 36-10-0104, GDP by industry) is a cube
of dimensions (Geography, Price, Industry, ...). Each member of each dimension
has a memberId. A coordinate names one memberId per dimension position; the
WDS answers the vector that sits at that coordinate. Keyless endpoints:

    POST .../t1/wds/rest/getCubeMetadata              [{"productId": 36100104}]
    POST .../t1/wds/rest/getSeriesInfoFromCubePidCoord [{"productId", "coordinate", "latestN"}]

Search rules:
* The query must name a table number (36-10-0104 or 36100104). The words that
  remain are matched against member names (case-insensitive).
* One candidate row per matching member. That member is set in its dimension;
  every other dimension uses its first member, and that default is stated.
* A candidate that the WDS cannot resolve to a vector is dropped, never guessed.
"""

from __future__ import annotations

import re
from typing import Any

from showme.engine.data_sources.macro.explorer import common
from showme.engine.data_sources.macro.explorer.common import ProviderError

CUBE_URL = "https://www150.statcan.gc.ca/t1/wds/rest/getCubeMetadata"
COORD_URL = "https://www150.statcan.gc.ca/t1/wds/rest/getSeriesInfoFromCubePidCoord"
SOURCE = "Statistics Canada (WDS table metadata)"
MAX_POSITIONS = 10
MAX_RESOLVE = 8
_TABLE_RE = re.compile(r"(?<!\d)(\d{2})-?(\d{2})-?(\d{4})(?!\d)")


def parse_table(query: str) -> tuple[int, str] | None:
    """Return ``(product_id, remaining_words)`` or None when no table number is named."""
    match = _TABLE_RE.search(query or "")
    if not match:
        return None
    product_id = int("".join(match.groups()))
    rest = (query[: match.start()] + " " + query[match.end():]).strip()
    return product_id, re.sub(r"\s+", " ", rest)


def table_number(product_id: int) -> str:
    """36100104 -> '36-10-0104'."""
    return f"{product_id // 1_000_000:02d}-{(product_id // 10_000) % 100:02d}-{product_id % 10_000:04d}"


def _success_object(payload: Any) -> dict[str, Any] | None:
    if not isinstance(payload, list) or not payload or not isinstance(payload[0], dict):
        return None
    first = payload[0]
    if first.get("status") != "SUCCESS" or not isinstance(first.get("object"), dict):
        return None
    return first["object"]


async def fetch_cube(product_id: int) -> dict[str, Any]:
    """Return ``{title, dimensions: [{position, name, members: [{id, name}]}]}``."""
    payload, _ = await common.cached(
        "statcan-cube", {"product": product_id}, common.TTL_LONG_CATALOG_S,
        lambda: common.request_json("POST", CUBE_URL, json_body=[{"productId": product_id}],
                                    min_gap_s=0.5),
        usable=lambda value: _success_object(value) is not None,
    )
    obj = _success_object(payload)
    if obj is None:
        raise ProviderError("not_found", f"Statistics Canada has no table {table_number(product_id)}",
                            "Check the table number, for example 36-10-0104.")
    dimensions: list[dict[str, Any]] = []
    for dim in obj.get("dimension") or []:
        if not isinstance(dim, dict) or not isinstance(dim.get("dimensionPositionId"), int):
            continue
        members = [
            {"id": m["memberId"], "name": str(m.get("memberNameEn") or "")}
            for m in (dim.get("member") or [])
            if isinstance(m, dict) and isinstance(m.get("memberId"), int)
        ]
        if members:
            dimensions.append({
                "position": dim["dimensionPositionId"],
                "name": str(dim.get("dimensionNameEn") or f"Dimension {dim['dimensionPositionId']}"),
                "members": members,
            })
    dimensions.sort(key=lambda d: d["position"])
    return {"title": str(obj.get("cubeTitleEn") or table_number(product_id)), "dimensions": dimensions}


def match_members(dimensions: list[dict[str, Any]], words: str, limit: int) -> list[dict[str, Any]]:
    """Members whose name contains a search word, best matches first."""
    terms = [w for w in re.split(r"[^a-z0-9]+", (words or "").lower()) if len(w) >= 2]
    if not terms:
        return []
    found: list[tuple[int, int, int, dict[str, Any], dict[str, Any]]] = []
    for dim in dimensions:
        for member in dim["members"]:
            name = member["name"].lower()
            hits = sum(1 for term in terms if term in name)
            if hits:
                found.append((-hits, dim["position"], member["id"], dim, member))
    found.sort(key=lambda item: item[:3])
    return [{"dimension": dim, "member": member, "hits": -hit} for hit, _, _, dim, member in found[:limit]]


def coordinate_for(dimensions: list[dict[str, Any]], selected: dict[int, int]) -> str:
    """Ten dotted memberIds: the chosen member per dimension, otherwise the first member."""
    by_position = {dim["position"]: dim for dim in dimensions}
    parts: list[str] = []
    for position in range(1, MAX_POSITIONS + 1):
        dim = by_position.get(position)
        if dim is None:
            parts.append("0")
        else:
            parts.append(str(selected.get(position, dim["members"][0]["id"])))
    return ".".join(parts)


async def resolve_vector(product_id: int, coordinate: str) -> int | None:
    """The vector at this coordinate, or None when the WDS does not know it."""
    payload, _ = await common.cached(
        "statcan-coord", {"product": product_id, "coord": coordinate}, common.TTL_LONG_CATALOG_S,
        lambda: common.request_json(
            "POST", COORD_URL,
            json_body=[{"productId": product_id, "coordinate": coordinate, "latestN": 1}],
            min_gap_s=0.5,
        ),
        usable=lambda value: _success_object(value) is not None,
    )
    obj = _success_object(payload)
    vector = obj.get("vectorId") if obj else None
    return int(vector) if isinstance(vector, int) else None


async def find_vectors(query: str, *, limit: int = 30) -> tuple[list[dict[str, Any]], list[str]]:
    """Return ``(rows, notes)``. Rows carry id/series_id as ``vNNN`` for the DEXP fetch."""
    parsed = parse_table(query)
    if parsed is None:
        raise ProviderError(
            "input_error",
            "Statistics Canada search needs a table number",
            "Add a table number, for example '36-10-0104 Ontario' or '34-10-0013 housing'.",
        )
    product_id, words = parsed
    if not words:
        raise ProviderError(
            "input_error",
            f"Add a word naming a member of table {table_number(product_id)}",
            "For example 'Ontario' or 'Gross domestic product'.",
        )
    cube = await fetch_cube(product_id)
    matches = match_members(cube["dimensions"], words, 10_000)
    cap = min(limit, MAX_RESOLVE)
    candidates = matches[:cap]
    notes = [
        "Each row sets one matching member and uses the first member of every other dimension.",
    ]
    if len(matches) > cap:
        notes.append(
            f"{len(matches)} members match {words!r}; the best {cap} are resolved to vectors. "
            "Add a word to narrow the search."
        )
    if not candidates:
        return [], notes + [f"No member of {cube['title']} matches {words!r}."]
    rows: list[dict[str, Any]] = []
    seen: set[int] = set()
    unresolved = 0
    for cand in candidates:
        dim, member = cand["dimension"], cand["member"]
        coordinate = coordinate_for(cube["dimensions"], {dim["position"]: member["id"]})
        vector = await resolve_vector(product_id, coordinate)
        if vector is None:
            unresolved += 1
            continue
        if vector in seen:
            continue
        seen.add(vector)
        rows.append({
            "provider": "statcan",
            "id": f"v{vector}",
            "series_id": f"v{vector}",
            "title": f"{cube['title']}: {dim['name']} = {member['name']}",
            "dataset": table_number(product_id),
            "frequency": None,
            "unit": None,
            "coordinate": coordinate,
        })
    if unresolved:
        notes.append(f"{unresolved} candidate coordinate(s) had no vector in the WDS and were left out.")
    return rows, notes


MAX_CUBE_MEMBERS = 300


def cube_summary(cube: dict[str, Any], product_id: int) -> dict[str, Any]:
    """The table's dimensions and members, for pickers. Members are capped and the cap is stated."""
    dimensions: list[dict[str, Any]] = []
    truncated = False
    for dim in cube["dimensions"]:
        members = dim["members"][:MAX_CUBE_MEMBERS]
        truncated = truncated or len(dim["members"]) > MAX_CUBE_MEMBERS
        dimensions.append({
            "position": dim["position"],
            "name": dim["name"],
            "members": [{"id": m["id"], "name": m["name"]} for m in members],
            "member_count": len(dim["members"]),
        })
    return {
        "title": cube["title"],
        "table": table_number(product_id),
        "product_id": product_id,
        "dimensions": dimensions,
        "truncated": truncated,
    }


def parse_filters(text: str) -> list[tuple[str, str]]:
    """``"Sex = Females; Age group = 25 to 54 years"`` -> ``[(dimension, member), ...]``.

    Each filter splits on its first ``=``. A filter without a dimension or a member is an input error.
    """
    pairs: list[tuple[str, str]] = []
    for chunk in (text or "").split(";"):
        chunk = chunk.strip()
        if not chunk:
            continue
        key, sep, value = chunk.partition("=")
        key, value = key.strip(), value.strip()
        if not sep or not key or not value:
            raise ProviderError(
                "input_error",
                f"filter {chunk!r} needs a dimension and a member",
                "Write filters as 'Sex = Females; Age group = 25 to 54 years'.",
            )
        pairs.append((key, value))
    return pairs


def resolve_filters(
    dimensions: list[dict[str, Any]], pairs: list[tuple[str, str]],
) -> tuple[dict[int, int], list[dict[str, str]], list[dict[str, str]]]:
    """Map filters to member ids. Returns ``(selected, chosen, defaults)``.

    ``selected`` maps a dimension position to a member id. ``chosen`` names each filter as
    resolved. ``defaults`` names every dimension no filter touched and the member it takes (the
    table's first member), so the answer states what it assumed. A dimension or member that is
    unknown or ambiguous is an input error that lists the valid choices; nothing is guessed.
    """
    selected: dict[int, int] = {}
    chosen: list[dict[str, str]] = []
    for dim_key, member_key in pairs:
        dim_low, member_low = dim_key.lower(), member_key.lower()
        dims = [d for d in dimensions if d["name"].lower() == dim_low] or [
            d for d in dimensions if dim_low in d["name"].lower()
        ]
        if not dims:
            names = ", ".join(d["name"] for d in dimensions) or "none"
            raise ProviderError(
                "input_error", f"this table has no dimension named {dim_key!r}",
                f"Dimensions of this table: {names}.",
            )
        hit: tuple[dict[str, Any], dict[str, Any]] | None = None
        for dim in dims:
            exact = [m for m in dim["members"] if m["name"].lower() == member_low]
            if exact:
                hit = (dim, exact[0])
                break
        if hit is None:
            for dim in dims:
                partial = [m for m in dim["members"] if member_low in m["name"].lower()]
                if len(partial) > 1:
                    names = "; ".join(m["name"] for m in partial[:8])
                    raise ProviderError(
                        "input_error", f"{member_key!r} matches {len(partial)} members of {dim['name']}",
                        f"Use the full member name, for example: {names}.",
                    )
                if partial:
                    hit = (dim, partial[0])
                    break
        if hit is None:
            raise ProviderError(
                "input_error", f"{member_key!r} is not a member of {dims[0]['name']}",
                "Pick a member from the dimension list of this table.",
            )
        dim, member = hit
        if selected.get(dim["position"], member["id"]) != member["id"]:
            raise ProviderError(
                "input_error", f"two filters choose different members of {dim['name']}",
                "Keep one member per dimension.",
            )
        selected[dim["position"]] = member["id"]
        chosen.append({"dimension": dim["name"], "member": member["name"]})
    defaults = [
        {"dimension": dim["name"], "member": dim["members"][0]["name"]}
        for dim in dimensions
        if dim["members"] and dim["position"] not in selected
    ]
    return selected, chosen, defaults


async def resolve_series(product_id: int, pairs: list[tuple[str, str]]) -> dict[str, Any]:
    """Table title, coordinate, vector (None when the WDS has none) and the filters as resolved."""
    cube = await fetch_cube(product_id)
    selected, chosen, defaults = resolve_filters(cube["dimensions"], pairs)
    coordinate = coordinate_for(cube["dimensions"], selected)
    vector = await resolve_vector(product_id, coordinate)
    return {
        "title": cube["title"],
        "table": table_number(product_id),
        "product_id": product_id,
        "coordinate": coordinate,
        "vector": vector,
        "filters": chosen,
        "defaults": defaults,
    }


__all__ = [
    "SOURCE", "coordinate_for", "cube_summary", "fetch_cube", "find_vectors", "match_members",
    "parse_filters", "parse_table", "resolve_filters", "resolve_series", "resolve_vector",
    "table_number",
]
