"""Review fixes for the Polymarket holders parser (crypto02).

Pure parser tests: no network. A holder row that does not carry its own
outcome index must not be filed under outcome 0 by default, because that puts
NO holders into the YES side of the split.
"""

from __future__ import annotations

from showme.engine.data_sources.alt import polymarket_detail as pd


def _holder(amount: float, **extra: object) -> dict[str, object]:
    row: dict[str, object] = {"proxy_wallet": "0x" + "ab" * 20, "amount": amount}
    row.update(extra)
    return row


def test_row_without_outcome_index_takes_the_block_index() -> None:
    payload = {
        "data": [
            {"token_id": "1", "holders": [_holder(10.0)]},
            {"token_id": "2", "holders": [_holder(4.0), _holder(6.0)]},
        ]
    }
    by = pd.parse_holders(payload)
    assert sorted(by) == ["0", "1"]
    assert [r["amount"] for r in by["0"]] == [10.0]
    assert [r["amount"] for r in by["1"]] == [6.0, 4.0]
    assert all(r["outcome_index"] == 1 for r in by["1"])


def test_block_outcome_index_is_used_before_block_position() -> None:
    payload = {
        "data": [
            {"outcome_index": 1, "holders": [_holder(3.0)]},
            {"outcome_index": 0, "holders": [_holder(7.0)]},
        ]
    }
    by = pd.parse_holders(payload)
    assert [r["amount"] for r in by["1"]] == [3.0]
    assert [r["amount"] for r in by["0"]] == [7.0]


def test_explicit_row_outcome_index_wins_over_the_block() -> None:
    payload = {"data": [{"holders": [_holder(5.0, outcome_index=1), _holder(2.0, outcome_index=0)]}]}
    by = pd.parse_holders(payload)
    assert [r["amount"] for r in by["1"]] == [5.0]
    assert [r["amount"] for r in by["0"]] == [2.0]


def test_zero_and_missing_amounts_stay_dropped_not_zeroed() -> None:
    payload = {"data": [{"holders": [_holder(0.0), {"proxy_wallet": "0xabc"}, _holder(1.5)]}]}
    by = pd.parse_holders(payload)
    assert [r["amount"] for r in by["0"]] == [1.5]
