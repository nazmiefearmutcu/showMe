"""ARENA is reachable through the catalog: handler registered, manifest seeded, controls consumed.

A class that only instantiates in a unit test does not prove the app can call it,
so these checks go through FunctionRegistry and the manifest registry.
"""
from __future__ import annotations

import importlib
import inspect
import pkgutil

import showme.manifest.seeds as seeds_pkg
from showme.engine.core.base_function import FunctionRegistry
from showme.manifest import registry as manifest_registry
from showme.manifest.enums import ControlKind
from showme.engine.functions.quant import arena


def _load_seeds() -> None:
    for mod in pkgutil.iter_modules(seeds_pkg.__path__):
        importlib.import_module(f"{seeds_pkg.__name__}.{mod.name}")


def test_handler_is_registered_under_its_code():
    cls = FunctionRegistry.get("ARENA")
    assert cls is arena.ARENAFunction


def test_handler_declares_a_one_line_description():
    assert arena.ARENAFunction.description
    assert "\n" not in arena.ARENAFunction.description


def test_manifest_is_seeded_and_names_the_same_code():
    _load_seeds()
    assert "ARENA" in manifest_registry.REGISTRY
    spec = manifest_registry.REGISTRY.get("ARENA")
    assert spec.code == "ARENA"
    assert spec.provenance.require_as_of and spec.provenance.require_source_list


def test_every_manifest_input_is_read_by_the_handler():
    _load_seeds()
    spec = manifest_registry.REGISTRY.get("ARENA")
    source = inspect.getsource(arena)
    for item in spec.inputs:
        assert f'params.get("{item.name}")' in source or f"params.get('{item.name}')" in source, item.name


def test_manifest_inputs_use_known_controls():
    _load_seeds()
    spec = manifest_registry.REGISTRY.get("ARENA")
    assert all(isinstance(i.control, ControlKind) for i in spec.inputs)
    action = next(i for i in spec.inputs if i.name == "action")
    assert action.options is not None and "view" in action.options
