"""Per-surface CSV column schemas (surface-csv-import).

A schema names the columns one surface reads. The shared parser keeps the header aliases
and delimiter handling, reports a missing column by name, and the SURF custom_csv handler
passes `schema` through. No network: the handler only parses the text it is given.
"""

from __future__ import annotations

import asyncio

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.misc import _surf_math as m
from showme.engine.functions.misc.surf import SURFFunction


def _run(**params):
    return asyncio.run(SURFFunction().execute(None, **params))


def test_surf_custom_csv_handler_is_registered():
    assert FunctionRegistry.get("SURF") is not None


def test_ivol_schema_parses_strike_dte_iv():
    out = m.parse_surface_csv("strike,dte,iv\n100,30,0.20\n110,30,0.22\n", schema="ivol")
    assert out["status"] == "ok"
    assert out["schema"] == "ivol"
    assert out["surface"]["x_labels"] == ["100", "110"]
    assert out["surface"]["y_labels"] == ["30"]
    assert out["surface"]["z"][0] == [pytest.approx(0.20), pytest.approx(0.22)]


def test_ivol_schema_accepts_header_aliases_and_semicolons():
    out = m.parse_surface_csv("Strike;DTE;Vol\n100;30;0.2\n", schema="ivol")
    assert out["status"] == "ok"
    assert out["rows"] == 1


def test_ovdv_schema_reads_delta_dte_skew():
    out = m.parse_surface_csv("delta,dte,skew\n25,30,1.5\n-25,30,2.0\n", schema="ovdv")
    assert out["status"] == "ok"
    assert out["surface"]["x_labels"] == ["25", "-25"]


def test_matrix_schema_reads_row_key_col_key_value():
    text = "row_key,col_key,value\nSPY,TLT,-0.3\nSPY,GLD,0.1\n"
    out = m.parse_surface_csv(text, schema="matrix")
    assert out["status"] == "ok"
    # col_key runs across (x), row_key runs down (y).
    assert out["surface"]["y_labels"] == ["SPY"]
    assert out["surface"]["x_labels"] == ["TLT", "GLD"]


def test_missing_schema_column_is_named_in_the_error():
    out = m.parse_surface_csv("delta,dte,iv\n25,30,0.2\n", schema="ovdv")
    assert out["status"] == "input_error"
    message = out["errors"][0]["message"]
    assert message.startswith("Missing column(s): skew (z)")
    assert "needs: delta (x), dte (y), skew (z)" in message


def test_missing_ivol_dte_is_named_with_its_axis():
    out = m.parse_surface_csv("strike,iv\n100,0.2\n", schema="ivol")
    assert out["status"] == "input_error"
    assert out["errors"][0]["message"].startswith("Missing column(s): dte (y)")


def test_unknown_schema_is_input_error_listing_known_schemas():
    out = m.parse_surface_csv("x,y,z\n1,2,3\n", schema="nope")
    assert out["status"] == "input_error"
    assert "ivol" in out["errors"][0]["message"]


def test_generic_parse_without_schema_is_unchanged():
    out = m.parse_surface_csv("strike,dte,iv\n100,30,0.2\n")
    assert out["status"] == "ok"
    assert out["schema"] is None


def test_schema_takes_the_canonical_column_before_a_generic_alias():
    # Both `value` and `iv` are in the file; the ivol schema reads `iv` for z.
    out = m.parse_surface_csv("strike,dte,value,iv\n100,30,9,0.2\n", schema="ivol")
    assert out["status"] == "ok"
    assert out["surface"]["z"][0][0] == pytest.approx(0.2)


def test_handler_passes_schema_and_reports_missing_column():
    ok = _run(surface="custom_csv", csv_text="strike,dte,iv\n100,30,0.2\n", schema="ivol")
    assert ok.data["status"] == "ok"
    assert ok.data["schema"] == "ivol"
    bad = _run(surface="custom_csv", csv_text="delta,dte,iv\n25,30,0.2\n", schema="ovdv")
    assert bad.data["status"] == "input_error"
    assert "skew" in bad.data["errors"][0]["message"]


def test_handler_blank_schema_uses_generic_aliases():
    res = _run(surface="custom_csv", csv_text="strike,dte,iv\n100,30,0.2\n", schema="")
    assert res.data["status"] == "ok"
    assert res.data["schema"] is None
