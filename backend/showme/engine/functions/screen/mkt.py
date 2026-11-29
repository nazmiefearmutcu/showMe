"""MKT — user-built market panel board: server-side default panel catalogue.

The board itself is persisted in the browser (``ui/src/lib/market-panels.ts``);
this handler supplies the default panels so the starting layout comes from the
same lists the rest of showMe quotes:

* regional equity baskets from ``asia.BASKETS`` (India, China ADRs, Japan,
  Korea, Hong Kong, US megacaps), and
* the world-index universe from WEI, grouped by its four regions.

Quotes are not fetched here. The pane streams them through the live quote hook,
so every panel shows its own transport state and snapshot age. Nothing in this
answer is a price; it is a list of symbols with names, a column hint and the
source each panel's quotes will carry.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Any

from showme.engine.core.base_function import BaseFunction, FunctionRegistry, FunctionResult
from showme.engine.core.instrument import Instrument
from showme.engine.functions.screen._funcs import _WORLD_INDEX_META, _world_index_symbols
from showme.engine.functions.screen.asia import BASKET_SOURCE, BASKETS

VIEWS = ("defaults",)
DEFAULTS_SOURCE = "showme default board catalogue (static lists; quotes stream from the keyless quote service)"
INDEX_SOURCE = "WEI world-index universe via the keyless quote service"
REGION_LABELS = {
    "americas": "Americas",
    "europe": "Europe",
    "asia": "Asia Pacific",
    "mea": "Middle East & Africa",
}
# Column hints for the first layout: three columns, each a short stack of panels.
BASKET_COLUMNS = {"us_megacaps": 0, "india": 1, "china_adr": 1, "japan": 2, "korea": 2, "hong_kong": 2}
REGION_COLUMNS = {"americas": 0, "europe": 1, "asia": 2, "mea": 0}


def _basket_panels() -> list[dict[str, Any]]:
    panels: list[dict[str, Any]] = []
    for key, (label, members) in BASKETS.items():
        panels.append({
            "id": f"basket-{key}",
            "title": label,
            "kind": "basket",
            "basket": key,
            "column": BASKET_COLUMNS.get(key, 0),
            "symbols": [symbol for symbol, _name in members],
            "names": {symbol: name for symbol, name in members},
            "source": BASKET_SOURCE,
        })
    return panels


def _index_panels() -> list[dict[str, Any]]:
    panels: list[dict[str, Any]] = []
    symbols = _world_index_symbols()
    for region, label in REGION_LABELS.items():
        region_symbols = [s for s in symbols if _WORLD_INDEX_META[s]["region"] == region]
        if not region_symbols:
            continue
        panels.append({
            "id": f"index-{region}",
            "title": f"World indices · {label}",
            "kind": "index",
            "region": region,
            "column": REGION_COLUMNS.get(region, 0),
            "symbols": region_symbols,
            "names": {s: _WORLD_INDEX_META[s]["name"] for s in region_symbols},
            "source": INDEX_SOURCE,
        })
    return panels


def default_panels() -> list[dict[str, Any]]:
    """Default panels in layout order: indices first in each column, then baskets."""
    indices = _index_panels()
    baskets = _basket_panels()
    return sorted([*indices, *baskets], key=lambda p: (p["column"], 0 if p["kind"] == "index" else 1))


@FunctionRegistry.register
class MKTFunction(BaseFunction):
    code = "MKT"
    name = "Market Board"
    category = "screen"
    asset_classes = ("equity", "index")
    description = "Default panel catalogue (regional baskets and world-index regions) for the user-built market board."
    # Bundled static lists: reference data, never a quote.
    DATA_MODE = "reference"

    def __init__(self, deps: Any = None) -> None:
        super().__init__(deps)

    async def execute(self, instrument: Instrument | None = None, **params: Any) -> FunctionResult:
        view = str(params.get("view") or "defaults").strip().lower()
        if view not in VIEWS:
            reason = f"view must be one of {', '.join(VIEWS)}, got {view!r}."
            return FunctionResult(
                code=self.code,
                instrument=instrument,
                data={"status": "input_error", "view": view, "reason": reason, "rows": [], "panels": []},
                metadata={"view": view, "live": False},
                sources=[],
                warnings=[reason],
            )
        panels = default_panels()
        as_of = datetime.now(UTC).isoformat()
        symbol_count = sum(len(p["symbols"]) for p in panels)
        data = {
            "status": "ok",
            "view": "defaults",
            "as_of": as_of,
            "source": DEFAULTS_SOURCE,
            "rows": [],
            "panels": panels,
            "summary": {"panels": len(panels), "symbols": symbol_count, "columns": 3},
            "warnings": [],
            "methodology": (
                "The board holds named panels of symbols in three columns. Default panels come from the curated "
                "regional basket lists and the WEI region grouping. Each panel's quotes stream separately and "
                "carry their own source and time; a symbol without a quote is shown as a gap, never a zero."
            ),
            "next_actions": ["Add a panel", "Edit a panel's symbols"],
        }
        return FunctionResult(
            code=self.code,
            instrument=instrument,
            data=data,
            metadata={"view": "defaults", "live": False},
            sources=[DEFAULTS_SOURCE],
            warnings=[],
        )


__all__ = ["MKTFunction", "default_panels", "VIEWS"]
