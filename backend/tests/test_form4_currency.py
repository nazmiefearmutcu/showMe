"""FORM4 declares the unit of its amounts in the payload.

The SEC and yfinance adapters are absent here, so no network is touched.
"""
from __future__ import annotations

import asyncio

from showme.engine.core.base_function import FunctionDeps, FunctionRegistry, FunctionResult
from showme.engine.functions.equity import form4 as form4_mod
from showme.engine.functions.equity.form4 import FORM4Function


def test_form4_is_registered() -> None:
    assert FunctionRegistry.get("FORM4") is not None


def test_form4_payload_declares_usd_on_the_fallback_path() -> None:
    result = asyncio.run(FORM4Function(FunctionDeps()).execute(symbol="AAPL"))
    assert isinstance(result.data, dict)
    assert result.data.get("currency") == form4_mod.FORM4_CURRENCY == "USD"


def test_form4_does_not_overwrite_an_existing_declaration() -> None:
    class _Fixed(FORM4Function):
        async def _execute(self, instrument=None, **params):  # type: ignore[override]
            return FunctionResult(code=self.code, instrument=None, data={"currency": "EUR"})

    result = asyncio.run(_Fixed(FunctionDeps()).execute(symbol="X"))
    assert result.data["currency"] == "EUR"
