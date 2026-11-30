"""EQS review fix (market01): a negative P/E is not the "lowest P/E".

No network: the sort is a pure function over an in-test frame.
"""

from __future__ import annotations

import pandas as pd

from showme.engine.functions.equity import eqs as eqs_mod


def test_pe_asc_puts_negative_pe_with_the_missing_values_last() -> None:
    frame = pd.DataFrame(
        [
            {"symbol": "LOSS", "pe": -12.0},
            {"symbol": "LOW", "pe": 8.0},
            {"symbol": "NONE", "pe": None},
            {"symbol": "MID", "pe": 20.0},
            {"symbol": "ZERO", "pe": 0.0},
        ]
    )
    ordered, applied, warning = eqs_mod._apply_sort(frame, "pe_asc")
    assert applied == "pe_asc"
    assert warning is None
    assert list(ordered["symbol"]) == ["LOW", "MID", "LOSS", "NONE", "ZERO"]


def test_pe_asc_does_not_change_the_frame_it_was_given() -> None:
    frame = pd.DataFrame([{"symbol": "A", "pe": -1.0}, {"symbol": "B", "pe": 5.0}])
    eqs_mod._apply_sort(frame, "pe_asc")
    assert list(frame["symbol"]) == ["A", "B"]
    assert list(frame["pe"]) == [-1.0, 5.0]
