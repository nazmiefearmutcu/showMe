"""GEX user CSV import (surface-csv-import, GEX ladder).

A strike-level file is parsed without any market fetch. Missing or non-numeric GEX is a
gap that is reported by line, never zero. The gamma flip and walls are not derived.
No network: the handler returns before any provider is touched.
"""

from __future__ import annotations

import asyncio
import math

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.core.data_mode import apply_data_mode
from showme.engine.functions.derivative import _gex_csv as g
from showme.engine.functions.derivative.gex import GEXFunction


def _run(**params):
    return asyncio.run(GEXFunction().execute(None, **params))


def test_gex_handler_is_registered():
    assert FunctionRegistry.get("GEX") is not None


def test_parse_sorts_strikes_and_accumulates_gex():
    out = g.parse_gex_csv("strike,gex\n110,-50\n100,120\n105,-20\n")
    assert out["status"] == "ok"
    assert [r["strike"] for r in out["rows"]] == [100.0, 105.0, 110.0]
    assert [r["cumulative_gex"] for r in out["rows"]] == [120.0, 100.0, 50.0]
    assert out["net_gex"] == 50.0
    assert out["n_strikes"] == 3


def test_parse_accepts_aliases_semicolon_tab_and_bom():
    text = "﻿Strike Price;Net GEX\n100;10\n"
    out = g.parse_gex_csv(text)
    assert out["status"] == "ok"
    assert out["rows"] == [{"strike": 100.0, "gex": 10.0, "cumulative_gex": 10.0}]
    tab = g.parse_gex_csv("k\tgamma_exposure\n95\t-3.5\n")
    assert tab["status"] == "ok"
    assert tab["net_gex"] == -3.5


def test_missing_column_is_named():
    out = g.parse_gex_csv("strike,volume\n100,5\n")
    assert out["status"] == "input_error"
    assert out["reason"].startswith("Missing column(s): gex.")
    assert out["rows"] == []


def test_non_numeric_gex_is_a_gap_reported_by_line_not_zero():
    out = g.parse_gex_csv("strike,gex\n100,10\n105,abc\n110,-4\n")
    assert out["status"] == "ok"
    assert [r["strike"] for r in out["rows"]] == [100.0, 110.0]
    assert out["n_strikes"] == 2
    assert out["net_gex"] == 6.0
    assert len(out["errors"]) == 1
    assert out["errors"][0]["line"] == 3
    assert "not read as zero" in out["errors"][0]["message"]


def test_bad_strike_and_duplicate_are_named_with_line_numbers():
    out = g.parse_gex_csv("strike,gex\n-5,1\n100,2\n100,3\nx,4\n")
    assert out["status"] == "ok"
    assert [r["strike"] for r in out["rows"]] == [100.0]
    lines = {e["line"] for e in out["errors"]}
    assert lines == {2, 4, 5}


def test_file_with_no_usable_row_is_input_error_with_errors_kept():
    out = g.parse_gex_csv("strike,gex\n100,nan\n")
    assert out["status"] == "input_error"
    assert out["rows"] == []
    assert out["errors"] and out["errors"][0]["line"] == 2


def test_empty_file_is_input_error():
    out = g.parse_gex_csv("   \n")
    assert out["status"] == "input_error"
    assert out["reason"] == "The file is empty."


def test_preview_is_first_twenty_rows():
    body = "\n".join(f"{100 + i},{i}" for i in range(30))
    out = g.parse_gex_csv("strike,gex\n" + body + "\n")
    assert out["n_strikes"] == 30
    assert len(out["preview"]) == g.PREVIEW_ROWS == 20


def test_row_cap_is_reported_and_rest_ignored():
    body = "\n".join(f"{100 + i},1" for i in range(g.MAX_ROWS + 3))
    out = g.parse_gex_csv("strike,gex\n" + body + "\n")
    assert out["n_strikes"] == g.MAX_ROWS
    assert any("More than" in e["message"] for e in out["errors"])


def test_handler_returns_user_csv_result_without_market_fetch():
    result = _run(user_csv_text="strike,gex\n100,10\n110,-4\n")
    data = result.data
    assert data["status"] == "ok"
    assert data["data_label"] == "USER CSV"
    assert data["summary"]["net_gex"] == 6.0
    assert data["summary"]["n_strikes"] == 2
    assert data["summary"]["gamma_flip"] is None
    assert data["summary"]["call_wall"] is None
    assert data["summary"]["put_wall"] is None
    assert result.sources == ["user_csv"]
    assert result.metadata["live"] is False
    assert result.metadata["data_mode"] == "user_supplied"


def test_handler_input_error_for_bad_file():
    result = _run(user_csv_text="strike,volume\n100,5\n")
    assert result.data["status"] == "input_error"
    # The handler sets no mode on a failure; the engine stamps the honest one.
    assert "data_mode" not in result.metadata
    assert apply_data_mode(result, GEXFunction.DATA_MODE).metadata["data_mode"] == "unavailable"
    assert result.data["rows"] == []
    assert result.data["summary"]["net_gex"] is None


def test_user_csv_never_reports_nan_as_a_value():
    result = _run(user_csv_text="strike,gex\n100,1\n")
    assert math.isfinite(result.data["summary"]["net_gex"])


def test_error_line_numbers_count_blank_lines_as_the_editor_shows_them():
    # Line 1 header, line 2 blank, line 3 a good row, line 4 blank, line 5 a bad GEX.
    out = g.parse_gex_csv("strike,gex\n\n100,10\n\n110,abc\n")
    assert out["status"] == "ok"
    assert out["n_strikes"] == 1
    assert out["errors"] == [
        {
            "line": 5,
            "message": "gex is not a finite number: 'abc'. The strike is left out, not read as zero.",
        }
    ]


def test_user_csv_result_is_not_attached_to_the_router_default_instrument():
    from showme.engine.core.instrument import AssetClass, Instrument

    default = Instrument(symbol="SPY", asset_class=AssetClass.ETF)
    result = asyncio.run(
        GEXFunction().execute(default, user_csv_text="strike,gex\n100,10\n", __explicit_symbol=False)
    )
    assert result.instrument is None
    assert result.data["data_label"] == "USER CSV"
