"""CORR's output contract must declare the per-symbol ``rows`` it returns.

The workflow editor types a manifest's result port from ``output_contract.rows``
(table when true). CORR's handler returns a ``rows`` list (one entry per symbol
with ``avg_pearson_correlation``), so the contract has to say so, or the
"Strongly correlated symbols" template would be rejected as a type mismatch.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from showme.manifest import REGISTRY, load_seeds

_BACKEND = Path(__file__).resolve().parents[1]


@pytest.fixture(scope="module", autouse=True)
def _load_seeds_once() -> None:
    load_seeds()


def test_corr_contract_declares_rows_and_the_handler_returns_them() -> None:
    manifest = REGISTRY.get("CORR")
    assert manifest.output_contract.rows is True
    corr_source = (
        _BACKEND / "showme" / "engine" / "functions" / "portfolio" / "corr.py"
    ).read_text(encoding="utf-8")
    assert '"rows": [' in corr_source
    assert '"avg_pearson_correlation": _avg_off_diagonal' in corr_source
