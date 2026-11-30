"""Wave 5 finish for the research items: football LBO band honesty, the DCFS net-debt bridge,
the stated EV/EBITDA multiple in the deal parser, and the scanner-fed premium regression.

Network is never touched: the EDGAR search, the filing-body reader and the reference-data
provider are all stubs.
"""

from __future__ import annotations

import asyncio
import json
import types

import pytest

from showme.analytical import deal_parser as dp
from showme.analytical import deal_store as store_mod
from showme.analytical import mna as m
from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.core.instrument import AssetClass, Instrument

AAPL = Instrument(symbol="AAPL", asset_class=AssetClass.EQUITY)


@pytest.fixture(autouse=True)
def _isolated_app_home(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path / "home"))


def _run(coro):
    return asyncio.run(coro)


def _mna_cls():
    import showme.engine.functions.equity.mna  # noqa: F401

    return FunctionRegistry.get("MNA")


def _dcfs_cls():
    import showme.engine.functions.equity.dcfs  # noqa: F401

    return FunctionRegistry.get("DCFS")


_LBO_PAYLOAD = {
    "entry_ebitda": 100.0, "entry_multiple": 8.0, "exit_multiple": 8.0, "ebitda_growth": 0.05,
    "hold_years": 5, "tax_rate": 0.25, "da_pct_ebitda": 0.10, "capex_pct_ebitda": 0.10,
    "nwc_pct_ebitda_change": 0.10, "transaction_fee_pct": 0.02, "financing_fee_pct": 0.02,
    "min_cash": 5.0, "sweep_pct": 1.0,
    "tranches": [{"name": "Senior", "x_ebitda": 4.0, "rate": 0.07, "amort_pct": 0.05, "sweep": True},
                 {"name": "Revolver", "amount": 0.0, "rate": 0.06, "amort_pct": 0.0,
                  "revolver": True, "commitment": 50.0}],
}


def _football(payload):
    return _run(_mna_cls()().execute(None, analysis="football_field", payload=json.dumps(payload)))


def _lbo_row(res):
    return [r for r in res.data["result"]["rows"] if r["method"].startswith("LBO")][0]


# ---- football field: LBO band honesty -----------------------------------------

def test_lbo_placeholder_reason_is_a_named_gap_not_a_price():
    res = _football({
        "methods": [{"name": "x", "low": 1.0, "high": 2.0}],
        "lbo": {"reason": "the LBO tab still holds the placeholder terms; enter your deal terms.",
                "shares_outstanding": 10.0, "existing_net_debt": 50.0,
                "target_irr_low": 0.20, "target_irr_high": 0.25},
    })
    row = _lbo_row(res)
    assert row["status"] == "insufficient_input"
    assert row["low"] is None and row["high"] is None
    assert "placeholder terms" in row["reason"]


def test_lbo_shares_and_net_debt_fall_back_to_the_reverse_dcf_inputs():
    res = _football({
        "methods": [{"name": "x", "low": 1.0, "high": 2.0}],
        "reverse_dcf": {"fcfe": 1.0e9, "years": 5, "terminal_growth": 0.025,
                        "discount_rate": 0.09, "shares_outstanding": 1.0e9, "net_debt": 250.0},
        "lbo": {"payload": _LBO_PAYLOAD, "target_irr_low": 0.20, "target_irr_high": 0.25},
    })
    row = _lbo_row(res)
    assert row["status"] == "ok" and row["low"] < row["high"]
    # The share count is a raw count from DCFS: 1e9 shares is 1,000 million.
    assert row["source"] == "lbo_inputs"


def test_lbo_band_names_the_source_of_each_bridge_input():
    from showme.engine.functions.equity import mna as mna_mod

    block = mna_mod._lbo_range_block(
        {"payload": _LBO_PAYLOAD, "target_irr_low": 0.20, "target_irr_high": 0.25},
        {"shares_outstanding": 1.0e9, "net_debt": 250.0},
    )
    assert block["status"] == "ok"
    assert block["inputs"]["shares_outstanding_m"] == pytest.approx(1000.0)
    assert block["inputs"]["existing_net_debt_m"] == pytest.approx(250.0)
    assert "reverse DCF" in block["inputs"]["sources"]["shares_outstanding"]
    assert "provider" in block["inputs"]["sources"]["existing_net_debt"]


def test_lbo_user_values_win_over_the_reverse_dcf_fallback():
    from showme.engine.functions.equity import mna as mna_mod

    block = mna_mod._lbo_range_block(
        {"payload": _LBO_PAYLOAD, "shares_outstanding": 500.0, "existing_net_debt": 10.0,
         "target_irr_low": 0.20, "target_irr_high": 0.25},
        {"shares_outstanding": 1.0e9, "net_debt": 250.0},
    )
    assert block["inputs"]["shares_outstanding_m"] == 500.0
    assert block["inputs"]["sources"] == {"shares_outstanding": "user input", "existing_net_debt": "user input"}


def test_lbo_without_net_debt_anywhere_still_names_the_field():
    res = _football({
        "methods": [{"name": "x", "low": 1.0, "high": 2.0}],
        "lbo": {"payload": _LBO_PAYLOAD, "shares_outstanding": 10.0,
                "target_irr_low": 0.20, "target_irr_high": 0.25},
    })
    row = _lbo_row(res)
    assert row["status"] == "insufficient_input"
    assert "existing_net_debt" in row["reason"]


# ---- DCFS net-debt bridge ------------------------------------------------------

class _Fetched:
    def __init__(self, raw):
        self.extras = {"raw": raw}


class _Provider:
    def __init__(self, raw=None, exc=None):
        self._raw = raw
        self._exc = exc

    async def fetch(self, request):
        if self._exc is not None:
            raise self._exc
        return _Fetched(self._raw)


def _bridge(deps, instrument=AAPL):
    from showme.engine.functions.equity import dcfs as dcfs_mod

    return _run(dcfs_mod._net_debt_bridge(deps, instrument))


_USD = {"currency": "USD", "financialCurrency": "USD"}


def test_net_debt_is_total_debt_less_cash_in_millions():
    out = _bridge(types.SimpleNamespace(yfinance=_Provider({"totalDebt": 110.0e9, "totalCash": 60.0e9, **_USD})))
    assert out["net_debt"] == pytest.approx(50000.0)
    assert out["reason"] is None and "totalDebt" in out["source"] and "USD millions" in out["source"]


def test_net_debt_in_a_currency_other_than_the_price_is_a_gap_not_a_usd_figure():
    # The balance sheet is in EUR while the shares trade in USD: no FX is applied, so no number.
    out = _bridge(types.SimpleNamespace(yfinance=_Provider(
        {"totalDebt": 110.0e9, "totalCash": 60.0e9, "currency": "USD", "financialCurrency": "EUR"})))
    assert out["net_debt"] is None
    assert "EUR" in out["reason"] and "USD" in out["reason"]


def test_net_debt_without_a_stated_currency_is_a_gap_with_reason():
    out = _bridge(types.SimpleNamespace(yfinance=_Provider({"totalDebt": 110.0e9, "totalCash": 60.0e9})))
    assert out["net_debt"] is None
    assert "currency" in out["reason"]


def test_net_debt_missing_total_is_a_gap_with_reason_not_zero():
    out = _bridge(types.SimpleNamespace(yfinance=_Provider({"totalDebt": 110.0e9, **_USD})))
    assert out["net_debt"] is None
    assert "total cash" in out["reason"]


def test_net_debt_without_provider_is_a_gap_with_reason():
    out = _bridge(types.SimpleNamespace(yfinance=None))
    assert out["net_debt"] is None and "no balance-sheet provider" in out["reason"]


def test_net_debt_provider_error_is_reported_not_raised():
    out = _bridge(types.SimpleNamespace(yfinance=_Provider(exc=RuntimeError("down"))))
    assert out["net_debt"] is None and "down" in out["reason"]


def test_dcfs_assumptions_carry_the_net_debt_bridge_fields():
    cls = _dcfs_cls()
    deps = FunctionDeps(yfinance=None)
    res = _run(cls(deps=deps).execute(AAPL, fcfe=1.0e9, shares_outstanding=1.0e9, wacc=0.09,
                                      growth_terminal=0.025))
    a = res.data["assumptions"]
    assert a["net_debt_millions"] is None
    assert "no balance-sheet provider" in a["net_debt_reason"]


# ---- EV / EBITDA multiple parser ----------------------------------------------

_URL = "https://www.sec.gov/Archives/edgar/data/1/doc.htm"


def test_ev_multiple_is_parsed_when_the_text_states_it():
    text = ("The transaction implies an enterprise value of $1.2 billion, or 12.5x adjusted EBITDA "
            "for the last twelve months.")
    fields = dp.parse_deal_document(text, url=_URL, label="8-K")
    assert fields["ev_multiple"]["status"] == "parsed"
    assert fields["ev_multiple"]["value"] == 12.5
    assert "12.5x adjusted EBITDA" in fields["ev_multiple"]["quote"]


def test_ev_multiple_accepts_times_wording():
    text = "At an implied enterprise value, the price is 9 times EBITDA."
    assert dp.parse_deal_document(text, url=_URL, label="8-K")["ev_multiple"]["value"] == 9.0


def test_ev_multiple_without_deal_context_is_not_stated():
    text = "Our margin rose to 3.0x EBITDA coverage in the quarter."
    assert dp.parse_deal_document(text, url=_URL, label="10-Q")["ev_multiple"]["status"] == "not_stated"


def test_ev_multiple_out_of_range_is_not_stated():
    text = "The implied enterprise value reflects 250x EBITDA on paper."
    assert dp.parse_deal_document(text, url=_URL, label="8-K")["ev_multiple"]["status"] == "not_stated"


# ---- stored deals feed the regression ------------------------------------------

def _stored_deal(store, i, *, with_multiple=True):
    fields = {f: {"status": "not_stated", "value": None, "source_url": None, "document": None, "quote": None}
              for f in dp.FIELDS}
    fields["premium"] = {"status": "parsed", "value": 0.20 + 0.02 * i, "source_url": _URL,
                         "document": "8-K", "quote": "q"}
    if with_multiple:
        fields["ev_multiple"] = {"status": "parsed", "value": 8.0 + 0.5 * i, "source_url": _URL,
                                 "document": "8-K", "quote": "q"}
    store_mod.upsert_deal(
        store, target=f"Target {i}", accession=f"acc-{i}", fields=fields,
        filing={"accession": f"acc-{i}", "filing_date": f"{2019 + i % 4}-06-01", "document_url": _URL},
        industry="Services", industry_basis="test", now="2026-11-30T00:00:00+00:00",
    )


def test_store_regression_rows_carry_premium_multiple_and_filing_year():
    store = store_mod.empty_store()
    _stored_deal(store, 0)
    _stored_deal(store, 1, with_multiple=False)
    rows = store_mod.summarise(store["deals"].values())["regression_rows"]
    by_key = {r["key"]: r for r in rows}
    assert len(rows) == 2
    with_mult = [r for r in rows if r["multiple"] is not None]
    without = [r for r in rows if r["multiple"] is None]
    assert len(with_mult) == 1 and len(without) == 1
    assert with_mult[0]["year"] == 2019 and with_mult[0]["premium"] == pytest.approx(0.20)
    assert by_key


def test_regression_over_stored_deals_needs_eight_complete_rows_before_a_fit():
    store = store_mod.empty_store()
    for i in range(7):
        _stored_deal(store, i)
    res = m.deal_regression({"rows": store_mod.summarise(store["deals"].values())["regression_rows"],
                             "target": "premium"})
    assert res["status"] == "insufficient_data"
    assert res["rows_used"] == 7 and res["required_rows"] == 8


def test_regression_over_stored_deals_fits_when_enough_complete_rows():
    store = store_mod.empty_store()
    for i in range(10):
        _stored_deal(store, i)
    res = m.deal_regression({"rows": store_mod.summarise(store["deals"].values())["regression_rows"],
                             "target": "premium"})
    assert res["status"] == "ok"
    assert res["rows_used"] == 10
    assert [c["term"] for c in res["coefficients"]] == ["intercept", "multiple", "year"]


# ---- scanner: premium regression block end to end ---------------------------

class _StubSEC:
    def __init__(self, hits):
        self._hits = hits

    async def search(self, query, *, forms=None, start=None, end=None, limit=50, **_):
        return self._hits


class _StubBodies:
    def __init__(self, texts):
        self._texts = texts

    async def document(self, url):
        return {"text": self._texts[url], "truncated": False}


def _scan_hit(i):
    return {
        "company": f"Acme {i}", "ticker": f"AC{i}", "cik": str(100 + i), "form": "8-K",
        "file_type": "8-K", "filing_date": f"{2019 + i % 8}-03-0{1 + i % 8}", "accession": f"0001-26-{i:06d}",
        "url": f"https://www.sec.gov/Archives/edgar/data/{100 + i}/x{i}.htm",
        "document_url": f"https://www.sec.gov/Archives/edgar/data/{100 + i}/doc{i}.htm",
        "snippet": "Item 1.01 Entry into a Material Definitive Agreement. Agreement and plan of merger.",
    }


def test_scan_reports_regression_over_scanned_deals_with_stated_terms(tmp_path):
    hits = [_scan_hit(i) for i in range(10)]
    texts = {
        h["document_url"]: (
            f"Stockholders of Target {i} to receive US$70 per share in cash, a {20 + 2 * i}% premium "
            f"to the unaffected price. The transaction implies an enterprise value of $1.2 billion, "
            f"or {8 + i * 0.5:.1f}x EBITDA."
        )
        for i, h in enumerate(hits)
    }
    deps = FunctionDeps(sec_efts=_StubSEC(hits), sec_filing_bodies=_StubBodies(texts))
    res = _run(_mna_cls()(deps=deps).execute(None, analysis="deal_scan"))
    assert res.data["status"] == "ok"
    reg = res.data["regression"]
    assert reg["target"] == "premium"
    assert reg["status"] == "ok", reg
    assert reg["rows_used"] == 10
    assert "EV/EBITDA" in res.data["regression_basis"]
    assert res.data["rows"][0]["ev_ebitda_multiple"] == pytest.approx(8.0)


def test_scan_regression_is_insufficient_and_says_so_with_few_deals():
    hits = [_scan_hit(0)]
    texts = {hits[0]["document_url"]: "A 25% premium per share. Enterprise value, 9x EBITDA."}
    deps = FunctionDeps(sec_efts=_StubSEC(hits), sec_filing_bodies=_StubBodies(texts))
    res = _run(_mna_cls()(deps=deps).execute(None, analysis="deal_scan"))
    assert res.data["regression"]["status"] == "insufficient_data"
    assert res.data["regression"]["coefficients"] is None


def test_a_stored_deal_without_a_stated_premium_is_counted_as_excluded_not_dropped():
    store = store_mod.empty_store()
    _stored_deal(store, 0)
    fields = {f: {"status": "not_stated", "value": None, "source_url": None, "document": None, "quote": None}
              for f in dp.FIELDS}
    store_mod.upsert_deal(
        store, target="No premium Co", accession="acc-np", fields=fields,
        filing={"accession": "acc-np", "filing_date": "2021-06-01", "document_url": _URL},
        industry="Services", industry_basis="test", now="2026-11-30T00:00:00+00:00",
    )
    rows = store_mod.summarise(store["deals"].values())["regression_rows"]
    assert len(rows) == 2
    res = m.deal_regression({"rows": rows, "target": "premium"})
    assert res["rows_supplied"] == 2 and res["rows_excluded"] == 1 and res["rows_used"] == 1
