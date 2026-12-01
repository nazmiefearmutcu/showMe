"""Drift guard: the Python signal-mode presets must equal the shared fixture.

The fixture at ui/src/lib/strategy-presets.fixture.json is also asserted by
ui/src/lib/strategy-presets.test.ts against the TypeScript templates, so the
two implementations cannot drift apart silently.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from showme.strategies.presets import PRESET_KINDS, preset_spec

FIXTURE_PATH = Path(__file__).resolve().parents[2] / "ui" / "src" / "lib" / "strategy-presets.fixture.json"


def _fixture() -> dict:
    data = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
    return {k: v for k, v in data.items() if not k.startswith("_")}


def _rule_dict(rule) -> dict:
    return rule.model_dump(exclude_none=True)


def _template(kind: str) -> dict:
    spec = preset_spec(kind)
    return {
        "indicators": [
            {"alias": r.alias, "id": r.id, "params": dict(r.params)} for r in spec.indicators
        ],
        "entry_rules": [_rule_dict(r) for r in spec.entry_rules],
        "exit_rules": [_rule_dict(r) for r in spec.exit_rules],
        "entry_logic": spec.entry_logic,
        "exit_logic": spec.exit_logic,
    }


def test_fixture_covers_every_python_preset():
    assert set(_fixture()) == set(PRESET_KINDS)


@pytest.mark.parametrize("kind", PRESET_KINDS)
def test_default_preset_matches_shared_fixture(kind):
    assert _template(kind) == _fixture()[kind]
