"""Manifest contract for the SWPM and CDSW derivative seeds."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

_HERE = Path(__file__).resolve()
_BACKEND_DIR = _HERE.parents[1]
if str(_BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(_BACKEND_DIR))

from showme.engine.core.base_function import FunctionRegistry  # noqa: E402
from showme.manifest import REGISTRY, Category, ControlKind, load_seeds  # noqa: E402

RATES_CODES = ("SWPM", "CDSW")


@pytest.fixture(scope="module", autouse=True)
def _load_seeds_once() -> None:
    load_seeds()


@pytest.mark.parametrize("code", RATES_CODES)
def test_rates_seed_is_registered_under_derivatives(code: str) -> None:
    entry = REGISTRY.get(code)
    assert entry.code == code
    assert entry.category == Category.DERIVATIVES


@pytest.mark.parametrize("code", RATES_CODES)
def test_rates_seed_meets_the_shape_floor(code: str) -> None:
    entry = REGISTRY.get(code)
    assert entry.inputs
    assert len(entry.methodology or "") >= 50
    assert entry.semantic_tests
    assert entry.output_contract.must_have


@pytest.mark.parametrize("code", RATES_CODES)
def test_rates_seed_states_the_curve_basis(code: str) -> None:
    assert "Treasury" in REGISTRY.get(code).methodology


def test_cdsw_requires_spread_and_recovery_inputs() -> None:
    required = {spec.name for spec in REGISTRY.get("CDSW").inputs if spec.required}
    assert {"spread_bps", "recovery_pct"} <= required


def test_swpm_has_no_required_fixed_rate_so_the_par_rate_can_show() -> None:
    fixed = next(spec for spec in REGISTRY.get("SWPM").inputs if spec.name == "fixed_rate_pct")
    assert fixed.required is False
    assert fixed.control == ControlKind.NUMBER


@pytest.mark.parametrize("code", RATES_CODES)
def test_rates_handler_is_registered_for_the_function_factory(code: str) -> None:
    # Import the handler modules so their @FunctionRegistry.register decorators run.
    import showme.engine.functions.derivative.cdsw  # noqa: F401
    import showme.engine.functions.derivative.swpm  # noqa: F401

    assert FunctionRegistry._instances.get(code) is not None
