"""Statistics Canada vector -> table and coordinate, and the member names behind a coordinate.

A WDS vector answers which table it belongs to (productId) and where it sits in
that table's cube (coordinate, ten dotted member ids). Keyless:

    POST https://www150.statcan.gc.ca/t1/wds/rest/getSeriesInfoFromVector   [{"vectorId": N}]

The cube metadata (dimension and member names) comes from ``statcan_finder``.
A vector the WDS does not know is reported as ``known: False`` with no table,
never as a guessed table.
"""

from __future__ import annotations

from typing import Any

from showme.engine.data_sources.macro.explorer import common, statcan_finder
from showme.engine.data_sources.macro.explorer.common import ProviderError

INFO_URL = "https://www150.statcan.gc.ca/t1/wds/rest/getSeriesInfoFromVector"
MIN_GAP_S = 0.5


def _success_object(payload: Any) -> dict[str, Any] | None:
    if not isinstance(payload, list) or not payload or not isinstance(payload[0], dict):
        return None
    first = payload[0]
    if first.get("status") != "SUCCESS" or not isinstance(first.get("object"), dict):
        return None
    return first["object"]


async def fetch_vector_info(vector_id: int) -> dict[str, Any]:
    """``{vector_id, known, product_id, table, coordinate}`` for one vector id.

    ``table`` is the dashed table number (36-10-0104) and is None when the WDS
    does not give a product id. Transport failures raise ``ProviderError``.
    """
    payload, from_cache = await common.cached(
        "statcan-vector-info", {"vector": vector_id}, common.TTL_LONG_CATALOG_S,
        lambda: common.request_json("POST", INFO_URL, json_body=[{"vectorId": vector_id}], min_gap_s=MIN_GAP_S),
        usable=lambda value: _success_object(value) is not None,
    )
    obj = _success_object(payload)
    if obj is None:
        return {"vector_id": vector_id, "known": False, "product_id": None, "table": None,
                "coordinate": None, "from_cache": from_cache}
    product = obj.get("productId")
    product_id = int(product) if isinstance(product, int) and product > 0 else None
    coordinate = obj.get("coordinate")
    return {
        "vector_id": vector_id,
        "known": True,
        "product_id": product_id,
        "table": statcan_finder.table_number(product_id) if product_id else None,
        "coordinate": str(coordinate) if isinstance(coordinate, str) and coordinate else None,
        "from_cache": from_cache,
    }


def describe_coordinate(dimensions: list[dict[str, Any]], coordinate: str | None) -> list[dict[str, str]]:
    """``[{dimension, member}]`` for every position whose member the cube names.

    Positions the coordinate leaves at 0 (not a dimension of this table) are skipped.
    """
    if not coordinate:
        return []
    parts = coordinate.split(".")
    by_position = {dim["position"]: dim for dim in dimensions}
    out: list[dict[str, str]] = []
    for index, part in enumerate(parts, start=1):
        dim = by_position.get(index)
        if dim is None or not part.isdigit():
            continue
        member_id = int(part)
        member = next((m for m in dim["members"] if m["id"] == member_id), None)
        if member is None:
            continue
        out.append({"dimension": dim["name"], "member": member["name"]})
    return out


async def describe_vector(vector_id: int) -> dict[str, Any]:
    """Table number, cube title and the coordinate's member names for one vector.

    A cube lookup that fails leaves ``cube_title`` and ``members`` empty and adds
    a note; the vector and table stay as the WDS states them.
    """
    info = await fetch_vector_info(vector_id)
    result: dict[str, Any] = {**info, "cube_title": None, "members": [], "notes": []}
    if not info["known"]:
        result["notes"].append(f"Statistics Canada does not list vector v{vector_id}")
        return result
    if info["product_id"] is None:
        result["notes"].append("Statistics Canada did not name the table for this vector")
        return result
    try:
        cube = await statcan_finder.fetch_cube(info["product_id"])
    except ProviderError as exc:
        result["notes"].append(f"table metadata unavailable: {exc.message}")
        return result
    result["cube_title"] = cube["title"]
    result["members"] = describe_coordinate(cube["dimensions"], info["coordinate"])
    return result


__all__ = ["INFO_URL", "describe_coordinate", "describe_vector", "fetch_vector_info"]
