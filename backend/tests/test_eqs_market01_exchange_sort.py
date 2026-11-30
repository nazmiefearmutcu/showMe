"""EQS wave 5 (market01): one exchange vocabulary, a sort the backend honours, facet coverage.

* Yahoo reports an exchange as a full name ("NasdaqGS") or a code ("NMS"). Both
  the batch and the per-symbol paths must produce the same venue label.
* ``sort_by`` from the builder's sort control runs before the row limit; a key the
  scan cannot honour is reported as a warning, never applied silently.
* ``facet_coverage`` says how many scanned rows reported each picker facet.

No network: the batch provider is an in-test fake.
"""

from __future__ import annotations

import asyncio

import pandas as pd
import pytest

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.functions.equity import eqs as eqs_mod


def test_eqs_is_registered_so_the_app_can_dispatch_it() -> None:
    assert FunctionRegistry.get("EQS") is not None


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("NasdaqGS", "NASDAQ"),
        ("NMS", "NASDAQ"),
        ("NasdaqGM", "NASDAQ"),
        ("NYSE", "NYSE"),
        ("NYQ", "NYSE"),
        ("NYSEArca", "NYSE Arca"),
        ("PCX", "NYSE Arca"),
        ("NYSE American", "NYSE American"),
        ("ASE", "NYSE American"),
        ("PNK", "OTC"),
        ("Frankfurt", "Frankfurt"),
        ("   ", None),
        (None, None),
    ],
)
def test_canonical_exchange_maps_names_and_codes_to_one_label(raw, expected) -> None:
    assert eqs_mod._canonical_exchange(raw) == expected


def test_batch_row_uses_the_same_label_for_a_code_and_a_full_name() -> None:
    by_name = eqs_mod._compose_live_row("AAA", {"fullExchangeName": "NasdaqGS"}, None, None)
    by_code = eqs_mod._compose_live_row("BBB", {"exchange": "NMS"}, None, None)
    assert by_name["exchange"] == by_code["exchange"] == "NASDAQ"


def test_refdata_exchange_wins_and_is_canonicalised() -> None:
    row = eqs_mod._compose_live_row("CCC", {"exchange": "NMS"}, {"exchange": "NYQ"}, None)
    assert row["exchange"] == "NYSE"


def test_normalize_raw_fields_canonicalises_the_exchange() -> None:
    fields = eqs_mod._normalize_raw_fields({"fullExchangeName": "NYSEArca"})
    assert fields["exchange"] == "NYSE Arca"


def _frame() -> pd.DataFrame:
    return pd.DataFrame(
        [
            {"symbol": "A", "marketCap": 10.0, "pe": 30.0, "dividend_yield": 0.01},
            {"symbol": "B", "marketCap": None, "pe": 10.0, "dividend_yield": 0.05},
            {"symbol": "C", "marketCap": 50.0, "pe": None, "dividend_yield": 0.0},
            {"symbol": "D", "marketCap": 30.0, "pe": 20.0, "dividend_yield": 0.03},
        ]
    )


def test_market_cap_desc_sorts_largest_first_with_missing_last() -> None:
    ordered, applied, warning = eqs_mod._apply_sort(_frame(), "market_cap_desc")
    assert applied == "market_cap_desc"
    assert warning is None
    assert list(ordered["symbol"]) == ["C", "D", "A", "B"]


def test_pe_asc_sorts_lowest_first_with_missing_last() -> None:
    ordered, applied, _ = eqs_mod._apply_sort(_frame(), "pe_asc")
    assert applied == "pe_asc"
    assert list(ordered["symbol"]) == ["B", "D", "A", "C"]


def test_div_yield_desc_sorts_highest_yield_first() -> None:
    ordered, _, _ = eqs_mod._apply_sort(_frame(), "div_yield_desc")
    assert list(ordered["symbol"])[0] == "B"


def test_matched_score_and_no_sort_keep_the_scan_order() -> None:
    frame = _frame()
    for key in ("matched_score", None, ""):
        ordered, applied, warning = eqs_mod._apply_sort(frame, key)
        assert list(ordered["symbol"]) == ["A", "B", "C", "D"]
        assert applied is None
        assert warning is None


def test_unknown_sort_key_is_a_warning_not_a_silent_sort() -> None:
    frame = _frame()
    ordered, applied, warning = eqs_mod._apply_sort(frame, "change_pct_desc")
    assert applied is None
    assert "not supported" in (warning or "")
    assert list(ordered["symbol"]) == ["A", "B", "C", "D"]


def test_sort_on_a_column_the_scan_did_not_return_warns() -> None:
    frame = _frame().drop(columns=["pe"])
    ordered, applied, warning = eqs_mod._apply_sort(frame, "pe_asc")
    assert applied is None
    assert "pe" in (warning or "")
    assert list(ordered["symbol"]) == ["A", "B", "C", "D"]


def test_facet_coverage_counts_rows_that_reported_each_facet() -> None:
    frame = pd.DataFrame(
        [
            {"symbol": "A", "country": "US", "exchange": "NASDAQ", "sector": None},
            {"symbol": "B", "country": "US", "exchange": None, "sector": "Technology"},
            {"symbol": "C", "country": "", "exchange": "NYSE", "sector": "Energy"},
        ]
    )
    coverage = eqs_mod._facet_coverage(frame)
    assert coverage["country"] == {"reported": 2, "rows": 3}
    assert coverage["exchange"] == {"reported": 2, "rows": 3}
    assert coverage["sector"] == {"reported": 2, "rows": 3}


class _BatchFake:
    """Batch quotes with one exchange spelled as a full name and one as a code."""

    def __init__(self) -> None:
        self._records = {
            "XA1": {"marketCap": 5.0e9, "trailingPE": 12.0, "fullExchangeName": "NasdaqGS", "beta": 1.0},
            "XA2": {"marketCap": 9.0e9, "trailingPE": 18.0, "exchange": "NYQ", "beta": 0.8},
            "XA3": {"marketCap": 1.0e9, "trailingPE": 9.0, "fullExchangeName": "NMS", "beta": 1.2},
        }

    async def fetch_refdata_batch(self, symbols, **_kwargs):
        return {str(s).upper(): dict(self._records[str(s).upper()]) for s in symbols if str(s).upper() in self._records}

    async def fetch(self, request):
        raise RuntimeError("refdata unavailable")


@pytest.fixture(autouse=True)
def _isolate_module_state(monkeypatch):
    eqs_mod._EQS_BATCH_CACHE.clear()
    eqs_mod._EQS_REFDATA_CACHE.clear()
    eqs_mod._SECURITY_MASTER_INDEX = None
    monkeypatch.setattr(eqs_mod, "_EQS_REFDATA_CURSOR", 0)
    monkeypatch.setattr(eqs_mod, "_EQS_REFDATA_ATTEMPTED", {}, raising=False)
    yield
    eqs_mod._EQS_BATCH_CACHE.clear()
    eqs_mod._EQS_REFDATA_CACHE.clear()


def _run(**params):
    fn = eqs_mod.EQSFunction(deps=FunctionDeps(yfinance=_BatchFake()))
    base = {
        "query": "marketCap > 0",
        "live_screen": True,
        "universe": ["XA1", "XA2", "XA3"],
        "refdata_screen_timeout": 1.0,
    }
    base.update(params)
    return asyncio.run(fn.execute(instrument=None, **base))


def test_execute_applies_sort_before_the_row_limit_and_reports_it() -> None:
    result = _run(sort_by="market_cap_desc", limit=2)
    assert list(result.data["symbol"]) == ["XA2", "XA1"]
    assert result.metadata["sort_by"] == "market_cap_desc"
    assert result.metadata["matched"] == 3
    assert result.metadata["returned"] == 2


def test_execute_without_sort_keeps_scan_order_and_reports_none() -> None:
    result = _run()
    assert list(result.data["symbol"]) == ["XA1", "XA2", "XA3"]
    assert result.metadata["sort_by"] is None


def test_execute_reports_one_exchange_label_and_facet_coverage() -> None:
    result = _run()
    rows = result.data.to_dict(orient="records")
    assert {row["exchange"] for row in rows} == {"NASDAQ", "NYSE"}
    assert result.metadata["facets"]["exchange"] == ["NASDAQ", "NYSE"]
    assert result.metadata["facet_coverage"]["exchange"] == {"reported": 3, "rows": 3}


def test_execute_unsupported_sort_surfaces_a_warning() -> None:
    result = _run(sort_by="change_pct_desc")
    assert any("not supported" in w for w in result.warnings)
    assert result.metadata["sort_by"] is None


# ---- wave 5 (finish): DSL exchange matching and MIC vocabulary (network mocked) ----


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("XNYS", "NYSE"),
        ("XNAS", "NASDAQ"),
        ("ARCX", "NYSE Arca"),
        ("XASE", "NYSE American"),
        ("XLON", "LSE"),
        ("XTKS", "TSE"),
        ("Toronto", "TSX"),
    ],
)
def test_canonical_exchange_maps_mic_codes_to_the_same_label(raw, expected) -> None:
    assert eqs_mod._canonical_exchange(raw) == expected


@pytest.mark.parametrize("spelling", ["NASDAQ", "NasdaqGS", "NMS", "XNAS"])
def test_dsl_exchange_equality_matches_any_spelling_of_the_venue(spelling) -> None:
    node = eqs_mod.parse_dsl(f'exchange = "{spelling}"')
    assert eqs_mod._eval(node, {"exchange": "NASDAQ"}) is True


def test_dsl_exchange_equality_does_not_match_another_venue() -> None:
    node = eqs_mod.parse_dsl('exchange = "NYSE"')
    assert eqs_mod._eval(node, {"exchange": "NASDAQ"}) is False


def test_dsl_exchange_inequality_uses_the_venue_not_the_spelling() -> None:
    node = eqs_mod.parse_dsl('exchange != "NYQ"')
    assert eqs_mod._eval(node, {"exchange": "NYSE"}) is False
    assert eqs_mod._eval(node, {"exchange": "NASDAQ"}) is True


def test_dsl_exchange_keeps_unknown_venues_as_given_and_still_compares_them() -> None:
    node = eqs_mod.parse_dsl('exchange = "Bursa Malaysia"')
    assert eqs_mod._eval(node, {"exchange": "Bursa Malaysia"}) is True
    assert eqs_mod._eval(node, {"exchange": "NYSE"}) is False


def test_dsl_exchange_missing_value_never_matches() -> None:
    node = eqs_mod.parse_dsl('exchange != "NYSE"')
    assert eqs_mod._eval(node, {"exchange": None}) is False
