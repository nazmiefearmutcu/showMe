"""EQS run id is minted by the backend (export provenance).

The pane's CSV export used to carry a client-generated ``eqs-<base36>`` id that
no server run ever saw. Every EQS response now carries ``metadata.run_id``
minted server-side, and it is unique per call. No network: the provider is a
fake batch quote.
"""

from __future__ import annotations

import asyncio

import pytest

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry
from showme.engine.functions.equity import eqs as eqs_mod

_SYMBOLS = ["RID1", "RID2"]


@pytest.fixture(autouse=True)
def _isolate_module_state(monkeypatch):
    eqs_mod._EQS_BATCH_CACHE.clear()
    eqs_mod._EQS_REFDATA_CACHE.clear()
    eqs_mod._SECURITY_MASTER_INDEX = None
    monkeypatch.setattr(eqs_mod, "_EQS_REFDATA_CURSOR", 0)
    yield
    eqs_mod._EQS_BATCH_CACHE.clear()
    eqs_mod._EQS_REFDATA_CACHE.clear()


class _BatchYF:
    async def fetch_refdata_batch(self, symbols, **_kwargs):
        return {
            str(s).upper(): {"marketCap": 1.0e9, "trailingPE": 10.0,
                             "priceToBook": 1.0, "dividendYield": 1.0}
            for s in symbols
            if str(s).upper() in _SYMBOLS
        }

    async def fetch(self, request):
        raise RuntimeError("no per-symbol REFDATA in this test")


def _run(query: str = "marketCap > 0"):
    fn = eqs_mod.EQSFunction(deps=FunctionDeps(yfinance=_BatchYF()))
    params = {"query": query, "live_screen": True, "universe": list(_SYMBOLS)}
    return asyncio.run(fn.execute(instrument=None, **params))


def test_eqs_is_registered_so_the_catalog_can_reach_it() -> None:
    assert FunctionRegistry.get("EQS") is not None


def test_response_carries_a_server_minted_run_id() -> None:
    result = _run()
    run_id = result.metadata.get("run_id")
    assert isinstance(run_id, str)
    assert run_id.startswith("eqs-")
    assert len(run_id) == len("eqs-") + 16


def test_run_id_is_unique_per_call() -> None:
    assert _run().metadata["run_id"] != _run().metadata["run_id"]


def test_run_id_is_present_on_the_no_match_path() -> None:
    result = _run(query="marketCap < 0")
    assert result.metadata["matched"] == 0
    assert str(result.metadata["run_id"]).startswith("eqs-")


class _EmptyYF:
    """Provider that answers nothing, so the live path has no rows."""

    async def fetch_refdata_batch(self, symbols, **_kwargs):
        return {}

    async def fetch(self, request):
        raise RuntimeError("no network in tests")


def test_run_id_is_present_on_the_provider_unavailable_path() -> None:
    fn = eqs_mod.EQSFunction(deps=FunctionDeps(yfinance=_EmptyYF()))
    result = asyncio.run(
        fn.execute(instrument=None, query="marketCap > 0", live_screen=True, universe=list(_SYMBOLS))
    )
    assert result.data["status"] == "provider_unavailable"
    assert str(result.metadata["run_id"]).startswith("eqs-")


def test_run_id_is_present_on_the_dsl_error_path() -> None:
    result = _run(query="marketCap >> ((")
    assert str(result.metadata["run_id"]).startswith("eqs-")
