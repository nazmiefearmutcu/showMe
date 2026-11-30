"""surfac01: FX forward points by pair x tenor (CIP derived, FRED rates, gaps not zeros).

FRED is replaced by an in-memory fake; nothing touches the network.
"""

from __future__ import annotations

import asyncio

import pandas as pd
import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.misc import _surf_math as m
from showme.engine.functions.misc import surf as surf_mod
from showme.engine.functions.misc.surf import CATALOGUE, FX_TENORS, SURFFunction


class _FakeSeries:
    def __init__(self, data: dict[str, dict[str, float]]) -> None:
        self.data = data

    async def series(self, sid, start=None):
        values = self.data.get(sid)
        if not values:
            return pd.DataFrame(columns=["value"])
        return pd.DataFrame({"value": list(values.values())}, index=pd.to_datetime(list(values)))


@pytest.fixture
def fred(monkeypatch):
    def install(data):
        monkeypatch.setattr(surf_mod, "fred_with_keyless_fallback", lambda *a, **k: _FakeSeries(data))
    return install


def _run(**params):
    return asyncio.run(SURFFunction().execute(None, **params)).data


def _flat(day_keys, value):
    return {d: value for d in day_keys}


def _days():
    dates = pd.bdate_range("2026-01-01", periods=80)
    return [d.date().isoformat() for d in dates]


def test_fx_forward_points_is_registered():
    assert FunctionRegistry.get("SURF") is SURFFunction


def test_tenor_grid_has_one_column_per_requested_tenor(fred):
    keys = _days()
    fred({
        "DEXUSEU": _flat(keys, 1.10),
        "DGS1MO": _flat(keys, 4.0), "DGS3MO": _flat(keys, 4.0),
        "DGS6MO": _flat(keys, 4.0), "DGS1": _flat(keys, 4.0),
        "IR3TIB01EZM156N": _flat(keys, 2.0),
    })
    payload = _run(surface="fx_forward_points", grid="tenor")
    grid = payload["surface_grid"]
    assert grid["x_labels"] == ["1M", "3M", "6M", "1Y"]
    assert payload["grid"] == "tenor"
    assert payload["lineage"]["sources"] == ["fred"]


def test_tenor_cell_matches_cip_formula_and_is_labelled(fred):
    keys = _days()
    fred({
        "DEXUSEU": _flat(keys, 1.10),
        "DGS1MO": _flat(keys, 4.0), "DGS3MO": _flat(keys, 4.0),
        "DGS6MO": _flat(keys, 4.0), "DGS1": _flat(keys, 4.0),
        "IR3TIB01EZM156N": _flat(keys, 2.0),
    })
    payload = _run(surface="fx_forward_points", grid="tenor")
    row = payload["surface_grid"]["y_labels"].index("EURUSD")
    value_3m = payload["surface_grid"]["z"][row][1]
    expected = m.cip_forward_points(1.10, 2.0, 4.0, FX_TENORS["3M"], 1e-4)["points"]
    assert value_3m == pytest.approx(expected, rel=1e-9)
    assert value_3m > 0  # quote USD above base EUR: forward above spot
    assert payload["cell_basis"] == "CIP derived"


def test_non_usd_leg_without_tenor_rate_is_a_gap_not_zero(fred):
    keys = _days()
    fred({
        "DEXUSEU": _flat(keys, 1.10),
        "DGS1MO": _flat(keys, 4.0), "DGS3MO": _flat(keys, 4.0),
        "DGS6MO": _flat(keys, 4.0), "DGS1": _flat(keys, 4.0),
        "IR3TIB01EZM156N": _flat(keys, 2.0),
    })
    payload = _run(surface="fx_forward_points", grid="tenor")
    row = payload["surface_grid"]["y_labels"].index("EURUSD")
    z = payload["surface_grid"]["z"][row]
    # EUR has only a 3M keyless rate: 1M, 6M and 1Y are null
    assert z[0] is None and z[2] is None and z[3] is None
    assert z[1] is not None
    gaps = payload["gaps"]
    assert any(g.startswith("EURUSD 1M") for g in gaps)


def test_tenor_grid_names_rate_series_per_leg(fred):
    keys = _days()
    fred({
        "DEXUSEU": _flat(keys, 1.10),
        "DGS3MO": _flat(keys, 4.0),
        "IR3TIB01EZM156N": _flat(keys, 2.0),
    })
    payload = _run(surface="fx_forward_points", grid="tenor", tenors="3M")
    extra = payload
    assert extra["leg_rates"]["USD"]["3M"]["series"] == "DGS3MO"
    assert extra["leg_rates"]["EUR"]["3M"]["series"] == "IR3TIB01EZM156N"
    assert extra["leg_rates"]["USD"]["3M"]["rate_pct"] == pytest.approx(4.0)
    assert "1Y" not in extra["leg_rates"]["EUR"]  # only requested tenors are reported


def test_tenors_parameter_selects_columns(fred):
    keys = _days()
    fred({"DEXUSEU": _flat(keys, 1.10), "DGS3MO": _flat(keys, 4.0), "DGS1": _flat(keys, 4.0),
          "IR3TIB01EZM156N": _flat(keys, 2.0)})
    payload = _run(surface="fx_forward_points", grid="tenor", tenors="1Y,3M")
    assert payload["surface_grid"]["x_labels"] == ["3M", "1Y"]


def test_date_grid_is_still_the_default_3M_view(fred):
    keys = _days()
    fred({"DEXUSEU": _flat(keys, 1.10), "DGS3MO": _flat(keys, 4.0), "IR3TIB01EZM156N": _flat(keys, 2.0)})
    payload = _run(surface="fx_forward_points", days=400)
    assert payload["surface_grid"]["x_labels"] != ["1M", "3M", "6M", "1Y"]
    assert payload["surface_grid"]["y_labels"]


def test_tenor_grid_without_any_spot_is_provider_unavailable(fred):
    fred({})
    payload = _run(surface="fx_forward_points", grid="tenor")
    assert payload["status"] == "provider_unavailable"
    assert payload["surface_grid"] is None


def test_catalogue_describes_the_tenor_view():
    entry = next(e for e in CATALOGUE if e["id"] == "fx_forward_points")
    assert "tenor" in entry["description"].lower()
    assert "CIP" in entry["description"]
