"""DEXP is served: registered handler, seed contract, and no dead controls.

A unit test that instantiates the class directly does not catch a missing
registration (the app then answers "unknown function"), so this file asserts
the registry lookup itself.
"""

from __future__ import annotations

import importlib
import pkgutil
from pathlib import Path

import showme.engine.functions as functions_pkg
from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.macro import dexp as dexp_module
from showme.engine.data_sources.macro import explorer
from showme.manifest.registry import REGISTRY
from showme.manifest.seeds import load_seeds
from showme.manifest.seeds.dexp_seed import dexp as dexp_manifest


def _import_all_functions() -> None:
    for mod in pkgutil.walk_packages(functions_pkg.__path__, functions_pkg.__name__ + "."):
        importlib.import_module(mod.name)


def test_dexp_is_registered_for_lookup_by_code():
    _import_all_functions()
    assert FunctionRegistry.get("DEXP") is not None
    assert FunctionRegistry.get("DEXP") is dexp_module.DEXPFunction


def test_dexp_has_a_one_line_description():
    assert dexp_module.DEXPFunction.description
    assert "\n" not in dexp_module.DEXPFunction.description


def test_dexp_seed_is_registered_in_the_manifest_registry():
    load_seeds()
    assert "DEXP" in REGISTRY.codes()
    assert REGISTRY.get("DEXP") is dexp_manifest


def test_every_seed_input_is_read_by_the_handler():
    src = Path(dexp_module.__file__).read_text(encoding="utf-8")
    unread = [spec.name for spec in dexp_manifest.inputs if f'"{spec.name}"' not in src]
    assert unread == [], f"seed declares inputs the handler never reads: {unread}"


def test_seed_preset_options_match_the_catalogue():
    seed_presets = next(spec for spec in dexp_manifest.inputs if spec.name == "preset").options
    assert sorted(seed_presets or []) == sorted(explorer.preset_keys())


def test_seed_provider_options_match_the_dispatcher():
    seed_providers = next(spec for spec in dexp_manifest.inputs if spec.name == "provider").options
    assert sorted(seed_providers or []) == sorted(explorer.PROVIDER_CODES)


def test_seed_declares_no_provider_mode_control():
    assert all(spec.name != "provider_mode" for spec in dexp_manifest.inputs)
