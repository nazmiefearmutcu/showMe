"""NOTE, FILES and DOCS must be reachable through the registry, not only importable.

Live QA of wave 1 found a handler that was importable and unit-tested but never
registered, so /api/fn answered "unknown function". These tests pin both the
handler registration and the manifest seed for each new code.
"""

from __future__ import annotations

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.manifest import REGISTRY, load_seeds

NEW_CODES = ("NOTE", "FILES", "DOCS")


@pytest.fixture(scope="module", autouse=True)
def _loaded():
    import showme.engine.functions.misc.docs  # noqa: F401
    import showme.engine.functions.misc.files  # noqa: F401
    import showme.engine.functions.misc.notes  # noqa: F401

    load_seeds()


@pytest.mark.parametrize("code", NEW_CODES)
def test_handler_is_registered(code: str) -> None:
    assert FunctionRegistry.get(code) is not None
    assert code in FunctionRegistry.codes()


@pytest.mark.parametrize("code", NEW_CODES)
def test_manifest_seed_is_registered_and_matches_handler(code: str) -> None:
    assert code in REGISTRY
    manifest = REGISTRY.get(code)
    handler = FunctionRegistry.get(code)
    assert manifest.code == handler.code == code


@pytest.mark.parametrize("code", NEW_CODES)
def test_handler_has_one_line_description(code: str) -> None:
    handler = FunctionRegistry.get(code)
    assert isinstance(handler.description, str)
    assert handler.description.strip()
    assert "\n" not in handler.description


def test_seed_inputs_are_read_by_handlers() -> None:
    """A declared input the handler never reads is a dead control (offline truth audit)."""
    import pathlib

    misc = pathlib.Path(__file__).resolve().parents[1] / "showme" / "engine" / "functions" / "misc"
    sources = {
        "NOTE": (misc / "notes.py").read_text(encoding="utf-8"),
        "FILES": (misc / "files.py").read_text(encoding="utf-8"),
        "DOCS": (misc / "docs.py").read_text(encoding="utf-8"),
    }
    for code, text in sources.items():
        for spec in REGISTRY.get(code).inputs:
            if spec.name == "action":
                continue
            assert f'"{spec.name}"' in text, f"{code} declares {spec.name!r} but never reads it"
