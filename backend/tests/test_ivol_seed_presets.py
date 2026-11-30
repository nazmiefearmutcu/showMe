"""IVOL control strip: the expiry presets and strike windows come from the seed.

The pane builds its DTE presets from the ``dte_max`` options and its strike windows
from the ``strike_window_pct`` options, so the seed is the single source of both.
"""

from __future__ import annotations

from showme.engine.core.base_function import FunctionRegistry

# Importing the derivative stubs registers the IVOL handler with FunctionRegistry.
from showme.engine.functions.derivative import _stubs  # noqa: F401
from showme.manifest.seeds.ivol_seed import ivol


def _inputs_by_name():
    return {spec.name: spec for spec in ivol.inputs}


def test_dte_max_options_are_the_expiry_presets_the_pane_offers():
    assert _inputs_by_name()["dte_max"].options == [30, 90, 365]


def test_strike_window_options_are_the_windows_the_pane_offers_with_the_seed_default():
    spec = _inputs_by_name()["strike_window_pct"]
    assert spec.options == [0, 5, 10, 20, 30]
    assert ivol.defaults["strike_window_pct"] == 30
    assert spec.options is not None and ivol.defaults["strike_window_pct"] in spec.options


def test_ivol_is_registered_so_the_app_can_answer_it():
    assert FunctionRegistry.get("IVOL") is not None
