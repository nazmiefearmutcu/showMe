"""Yahoo quote batches distinguish exchange suffixes from US share classes."""

from types import SimpleNamespace

import pytest

from showme.engine.data_sources.equity.yfinance_adapter import (
    YFinanceAdapter,
    _yahoo_batch_symbol,
)


@pytest.mark.parametrize(("requested", "transport"), [
    ("SHEL.L", "SHEL.L"), ("AZN.L", "AZN.L"), ("HSBA.L", "HSBA.L"),
    ("7203.T", "7203.T"), ("ABC.V", "ABC.V"), ("SAP.DE", "SAP.DE"),
    ("MC.PA", "MC.PA"), ("BRK.B", "BRK-B"), ("BF.B", "BF-B"),
])
def test_yahoo_batch_keeps_registered_exchange_suffixes_and_maps_class_shares(requested, transport):
    assert _yahoo_batch_symbol(requested) == transport


async def test_batch_preserves_london_symbols_and_roundtrips_us_share_class_keys():
    calls = []

    class Client:
        async def get(self, path, **kwargs):
            calls.append((path, kwargs))
            symbols = kwargs["params"]["symbols"].split(",")
            supported = {"SHEL.L", "AZN.L", "HSBA.L", "BRK-B", "BF-B"}
            rows = [{"symbol": symbol, "marketCap": 123, "regularMarketPrice": 25}
                    for symbol in symbols if symbol in supported]
            return SimpleNamespace(status_code=200, raise_for_status=lambda: None,
                                   json=lambda: {"quoteResponse": {"result": rows}})

    requested = ["SHEL.L", "AZN.L", "HSBA.L", "BRK.B", "BF.B"]
    payload = await YFinanceAdapter()._yahoo_quote_chunk(Client(), requested, "test-crumb", 1)
    assert set(payload) == set(requested)
    assert all(row["marketCap"] == 123 for row in payload.values())
    assert calls[0][1]["params"]["symbols"] == "SHEL.L,AZN.L,HSBA.L,BRK-B,BF-B"
