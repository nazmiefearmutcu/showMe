"""GEO seed contract: manifest registered, inputs read by the handler, no fake controls."""
from __future__ import annotations

from pathlib import Path

from showme.engine.functions.news import geo as geo_module
from showme.manifest.registry import REGISTRY
from showme.manifest.seeds import geo_seed


def test_geo_manifest_is_registered_with_the_geo_code():
    manifests = {m.code: m for m in REGISTRY.all()}
    assert "GEO" in manifests
    assert manifests["GEO"].provider_chain.primary == "gdelt"


def test_every_geo_seed_input_is_read_by_the_handler():
    src = Path(geo_module.__file__).read_text(encoding="utf-8")
    unread = [spec.name for spec in geo_seed.geo.inputs if f'"{spec.name}"' not in src]
    assert unread == [], f"seed declares inputs the handler ignores: {unread}"


def test_geo_seed_declares_the_honest_states_it_returns():
    src = Path(geo_module.__file__).read_text(encoding="utf-8")
    for status in ("provider_unavailable", "empty", "input_error", "ok"):
        assert f'"{status}"' in src


def test_geo_handler_is_the_registered_geo_function():
    assert geo_module.GEOFunction.code == "GEO"
    assert geo_module.GEOFunction.category == "news"
