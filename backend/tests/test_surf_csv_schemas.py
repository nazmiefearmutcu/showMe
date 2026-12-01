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


# ----------------------------------------------------------- every grid surface


EXPECTED_SCHEMA_IDS = {
    "ivol", "ovdv", "matrix", "oas", "forward_curve", "crack_crush", "realised_vol",
    "realised_vol_roots", "policy_path", "fx_forward_points", "basket_var", "rolling_beta",
    "rolling_drawdown", "pca", "stress_pnl", "ois_basis", "country_yields", "xccy_basis",
    "gc3d", "crvf",
    "vol_cube_equity", "cds_curve", "swaption_vol", "capfloor_vol", "credit_transition",
    "recovery_rates",
}


def test_every_grid_surface_has_a_schema_and_no_extras():
    # Mirrors ui/src/functions/surf-csv-schemas.test.ts; change both together.
    assert set(m.SURFACE_SCHEMAS) == EXPECTED_SCHEMA_IDS
    assert set(m.SCHEMA_TITLES) == EXPECTED_SCHEMA_IDS


@pytest.mark.parametrize(
    ("schema", "header", "row", "x_label", "y_label", "z_value"),
    [
        ("oas", "date,rating,oas", "2026-01-02,AAA,80", "2026-01-02", "AAA", 80.0),
        ("forward_curve", "contract,date,settlement", "Dec 2026,2026-11-30,72.5", "Dec 2026", "2026-11-30", 72.5),
        ("policy_path", "date,contract,implied_rate", "2026-10-01,ZQ Oct 2026,4.3", "2026-10-01", "ZQ Oct 2026", 4.3),
        ("realised_vol", "date,window,vol", "2026-10-01,21D,0.18", "2026-10-01", "21D", 0.18),
        ("pca", "component,asset,loading", "PC1,SPY,0.6", "PC1", "SPY", 0.6),
        ("stress_pnl", "position,scenario,pnl", "SPY,GFC,-1200", "SPY", "GFC", -1200.0),
        ("country_yields", "month,country,yield", "2026-10,US,4.1", "2026-10", "US", 4.1),
        ("gc3d", "date;tenor;rate", "2026-10-01;10Y;4.12", "10Y", "2026-10-01", 4.12),
        ("crvf", "maturity,date,yield", "2Y,2026-10-01,3.9", "2Y", "2026-10-01", 3.9),
    ],
)
def test_new_schema_reads_its_own_columns_on_the_axes_the_surface_draws(
    schema, header, row, x_label, y_label, z_value
):
    out = m.parse_surface_csv(f"{header}\n{row}\n", schema=schema)
    assert out["status"] == "ok", out["errors"]
    assert out["schema"] == schema
    assert out["surface"]["x_labels"] == [x_label]
    assert out["surface"]["y_labels"] == [y_label]
    assert out["surface"]["z"][0][0] == pytest.approx(z_value)


@pytest.mark.parametrize(
    ("schema", "header", "row", "x_label", "y_label", "z_value"),
    [
        ("vol_cube_equity", "expiry,strike,iv", "3M,100,0.21", "3M", "100", 0.21),
        ("cds_curve", "tenor,issuer,spread_bp", "5Y,ACME,85", "5Y", "ACME", 85.0),
        ("swaption_vol", "tenor,expiry,vol_bp", "10Y,1Y,95", "10Y", "1Y", 95.0),
        ("capfloor_vol", "strike,maturity,vol", "0.03,2Y,0.4", "0.03", "2Y", 0.4),
        ("credit_transition", "to_rating,from_rating,probability", "BBB,A,0.05", "BBB", "A", 0.05),
        ("recovery_rates", "year,seniority,recovery_rate", "2025,senior secured,0.62", "2025", "senior secured", 0.62),
    ],
)
def test_licensed_feed_surface_reads_its_own_columns_from_a_user_file(
    schema, header, row, x_label, y_label, z_value
):
    out = m.parse_surface_csv(f"{header}\n{row}\n", schema=schema)
    assert out["status"] == "ok", out["errors"]
    assert out["surface"]["x_labels"] == [x_label]
    assert out["surface"]["y_labels"] == [y_label]
    assert out["surface"]["z"][0][0] == pytest.approx(z_value)


def test_licensed_feed_surface_missing_column_is_named():
    out = m.parse_surface_csv("tenor,issuer,level\n5Y,ACME,85\n", schema="cds_curve")
    assert out["status"] == "input_error"
    assert out["errors"][0]["message"].startswith("Missing column(s): spread_bp (z)")


def test_preview_lists_the_first_twenty_parsed_rows_with_their_file_lines():
    # A blank line above the header and a rejected row at line 4 shift the numbering; the
    # preview counts parsed data rows (not cells) and keeps each row's physical line number.
    lines = ["", "strike,dte,iv", "100,30,0.20", "100,60,abc"]
    for i in range(25):
        lines.append(f"{110 + i},30,0.{20 + i:02d}")
    out = m.parse_surface_csv("\n".join(lines) + "\n", schema="ivol")
    assert out["status"] == "ok"
    assert out["rows"] == 26
    assert len(out["preview"]) == m.PREVIEW_ROWS == 20
    assert out["preview"][0] == {"line": 3, "x": "100", "y": "30", "z": pytest.approx(0.20)}
    assert out["preview"][1]["line"] == 5  # the rejected line 4 is skipped, not previewed


def test_preview_is_rows_not_grid_cells():
    # Two x values and two y values make four grid cells; the preview still lists rows.
    text = "strike,dte,iv\n100,30,0.2\n110,30,0.2\n100,60,0.3\n110,60,0.3\n"
    out = m.parse_surface_csv(text, schema="ivol")
    assert len(out["preview"]) == 4
    assert [row["line"] for row in out["preview"]] == [2, 3, 4, 5]


def test_handler_reports_rows_parsed_beside_the_preview():
    rows = "strike,dte,iv\n" + "".join(f"{100 + i},30,0.2\n" for i in range(30))
    res = _run(surface="custom_csv", csv_text=rows, schema="ivol")
    assert res.data["status"] == "ok"
    assert res.data["rows_parsed"] == 30
    assert len(res.data["preview"]) == 20


def test_policy_path_header_aliases_and_semicolon_are_accepted():
    out = m.parse_surface_csv("Date;Contract;Rate\n2026-10-01;ZQ Oct 2026;4.3\n", schema="policy_path")
    assert out["status"] == "ok"
    assert out["surface"]["z"][0][0] == pytest.approx(4.3)


def test_missing_column_on_a_new_schema_names_the_column_and_axis():
    out = m.parse_surface_csv("date,contract,rate_x\n2026-10-01,ZQ Oct,4.3\n", schema="policy_path")
    assert out["status"] == "input_error"
    message = out["errors"][0]["message"]
    assert message.startswith("Missing column(s): implied_rate (z)")
    assert "needs: date (x), contract (y), implied_rate (z)" in message


def test_new_schema_gap_cells_stay_null_not_zero():
    out = m.parse_surface_csv(
        "contract,date,settlement\nDec 2026,2026-11-30,72.5\nJan 2027,2026-11-30,\n"
        "Jan 2027,2026-12-01,71\n",
        schema="forward_curve",
    )
    # The empty settlement line is reported and the (Jan 2027, 2026-11-30) cell is a gap.
    assert out["status"] == "ok"
    assert out["surface"]["z"][0][1] is None  # Jan 2027 on 2026-11-30 is a gap
    assert out["surface"]["z"][1][1] == pytest.approx(71.0)
    assert out["errors"] and out["errors"][0]["line"] == 3


def test_handler_passes_a_new_schema_and_labels_user_csv():
    res = _run(surface="custom_csv", csv_text="date,contract,implied_rate\n2026-10-01,ZQ Oct,4.3\n",
               schema="policy_path")
    assert res.data["status"] == "ok"
    assert res.data["schema"] == "policy_path"
    assert res.data["data_label"] == "USER CSV"


def test_surface_csv_error_lines_count_blank_lines_as_the_editor_shows_them():
    # Line 1 header, line 2 blank, line 3 good, line 4 blank, line 5 non-numeric z.
    out = m.parse_surface_csv("strike,dte,iv\n\n100,30,0.20\n\n110,30,n/a\n", schema="ivol")
    assert out["status"] == "ok"
    assert out["errors"] == [
        {"line": 5, "message": "z is not a finite number: 'n/a'."}
    ]


def test_missing_schema_column_is_reported_on_the_header_line_after_blank_lines():
    out = m.parse_surface_csv("\n\nstrike,iv\n100,0.2\n", schema="ivol")
    assert out["status"] == "input_error"
    assert out["errors"][0]["line"] == 3


def test_axis_cap_never_draws_the_rejected_201st_value_as_an_empty_column():
    rows = "\n".join(f"{k},30,0.2" for k in range(201))
    out = m.parse_surface_csv("strike,dte,iv\n" + rows + "\n", schema="ivol")
    assert out["status"] == "ok"
    assert len(out["surface"]["x_labels"]) == m.MAX_IMPORT_AXIS
    assert out["surface"]["x_labels"][-1] == str(m.MAX_IMPORT_AXIS - 1)
    assert any("capped" in e["message"] for e in out["errors"])


def test_tab_delimited_ivol_parses_like_comma_input():
    out = m.parse_surface_csv("strike\tdte\tiv\n100\t30\t0.20\n110\t30\t0.22\n", schema="ivol")
    assert out["status"] == "ok"
    assert out["rows"] == 2
    assert out["surface"]["x_labels"] == ["100", "110"]
    assert out["surface"]["z"][0] == [pytest.approx(0.20), pytest.approx(0.22)]


def test_tab_delimited_ovdv_with_header_aliases_is_read():
    out = m.parse_surface_csv("Delta\tDTE\tSkew\n25\t30\t1.5\n-25\t30\t2.0\n", schema="ovdv")
    assert out["status"] == "ok"
    assert out["surface"]["x_labels"] == ["25", "-25"]


def test_tab_delimited_matrix_is_read():
    out = m.parse_surface_csv("row_key\tcol_key\tvalue\nSPY\tTLT\t-0.3\nSPY\tGLD\t0.1\n", schema="matrix")
    assert out["status"] == "ok"
    assert out["surface"]["x_labels"] == ["TLT", "GLD"]


def test_tab_delimited_missing_column_is_named_with_its_line_number():
    out = m.parse_surface_csv("delta\tdte\tiv\n25\t30\t0.2\n", schema="ovdv")
    assert out["status"] == "input_error"
    assert out["errors"][0]["message"].startswith("Missing column(s): skew (z)")


def test_tab_row_with_too_few_cells_is_reported_by_physical_line():
    out = m.parse_surface_csv("strike\tdte\tiv\n100\t30\t0.2\n110\t30\n", schema="ivol")
    lines = [e["line"] for e in out.get("errors", [])]
    assert 3 in lines


def test_rejected_line_count_is_not_capped_at_the_listed_errors():
    # More rejected lines than the listed errors (MAX_ERRORS): the true count is still reported.
    lines = ["strike,dte,iv", "100,30,0.20"] + [f"{110 + i},30,abc" for i in range(60)]
    out = m.parse_surface_csv("\n".join(lines) + "\n", schema="ivol")
    assert out["status"] == "ok"
    assert out["error_count"] == 60
    assert len(out["errors"]) == m.MAX_ERRORS == 50


def test_handler_reports_the_true_rejected_line_count():
    lines = ["strike,dte,iv", "100,30,0.20"] + [f"{110 + i},30,abc" for i in range(60)]
    res = _run(surface="custom_csv", csv_text="\n".join(lines) + "\n", schema="ivol")
    assert res.data["status"] == "ok"
    assert res.data["error_count"] == 60
    assert len(res.data["errors"]) == 50


def test_header_level_rejection_reports_one_rejected_line_not_zero():
    # A header that lacks a required column is one rejected line. The count must not read 0,
    # which the SURF pane would show as "Lines not imported (0)".
    out = m.parse_surface_csv("foo;bar\n1;2\n", schema="ivol")
    assert out["status"] == "input_error"
    assert out["error_count"] == 1
    res = _run(surface="custom_csv", csv_text="foo;bar\n1;2\n", schema="ivol")
    assert res.data["status"] == "input_error"
    assert res.data["error_count"] == 1


def test_handler_all_rows_rejected_reports_the_true_rejected_line_count():
    # Semicolon file with decimal commas: every row fails, so no row is accepted (input_error).
    # The true rejected total must reach the UI, not the 50 listed errors.
    lines = ["strike;dte;iv"] + [f"{100 + i};30;0,20" for i in range(75)]
    res = _run(surface="custom_csv", csv_text="\n".join(lines) + "\n", schema="ivol")
    assert res.data["status"] == "input_error"
    assert res.data["error_count"] == 75
    assert len(res.data["errors"]) == 50
