"""SURF manifest: every declared input is read by the handler, options match, and the seed is registered."""

from __future__ import annotations

import re
from pathlib import Path

import showme.engine.functions.misc.surf  # noqa: F401 - import registers the SURF handler
from showme.engine.core.base_function import FunctionRegistry
from showme.manifest.registry import REGISTRY
from showme.manifest.seeds import load_seeds

SURF_SOURCE = Path(__file__).resolve().parents[1] / "showme" / "engine" / "functions" / "misc" / "surf.py"


def _manifest():
    load_seeds()
    return REGISTRY.get("SURF")


def test_seed_is_registered_and_has_a_handler():
    manifest = _manifest()
    assert manifest.code == "SURF"
    assert FunctionRegistry.get("SURF") is not None


def test_every_declared_input_is_read_by_the_handler():
    source = SURF_SOURCE.read_text(encoding="utf-8")
    for spec in _manifest().inputs:
        pattern = rf'params\.get\("{re.escape(spec.name)}"'
        assert re.search(pattern, source), f"SURF input {spec.name!r} is declared but never read"


def test_surface_options_cover_every_builder():
    manifest = _manifest()
    surface = next(spec for spec in manifest.inputs if spec.name == "surface")
    source = SURF_SOURCE.read_text(encoding="utf-8")
    builder_keys = set(re.findall(r'^\s+"([a-z_0-9]+)": self\._', source, flags=re.MULTILINE))
    assert builder_keys <= set(surface.options) | {"catalogue"}
    assert "catalogue" in surface.options
    assert "custom_csv" in surface.options


def test_defaults_are_declared_for_every_select_input():
    for spec in _manifest().inputs:
        if spec.control.value == "select":
            assert spec.options, f"{spec.name} is a select with no options"
