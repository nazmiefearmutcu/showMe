"""NINF nearby infrastructure: distance maths, radius filter, honest dataset states, registration."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.services import nearby_infra as ni
from showme.engine.functions.news.ninf import NINFFunction
from showme.manifest.registry import REGISTRY

import showme.manifest.seeds.ninf_seed  # noqa: F401  (registers the manifest)


LONDON = (51.5074, -0.1278)
PARIS = (48.8566, 2.3522)


def _dataset() -> dict:
    return {
        "as_of": "2026-01-01",
        "sources": [{"id": "wpi", "name": "World Port Index (test)", "licence": "public domain"}],
        "licence": "test fixture",
        "items": [
            {"kind": "port", "name": "Near Port", "lat": 51.6, "lon": -0.1, "source": "wpi", "id": "1"},
            {"kind": "port", "name": "Far Port", "lat": 48.8566, "lon": 2.3522, "source": "wpi", "id": "2"},
            {"kind": "airport", "name": "Edge Airport", "lat": 52.8, "lon": -0.1, "source": "wpi", "id": "3"},
            {"kind": "airport", "name": "Bad row", "lat": 999, "lon": 0, "source": "wpi", "id": "4"},
            {"kind": "bogus", "name": "Unknown kind", "lat": 51.5, "lon": -0.1, "source": "wpi", "id": "5"},
            {"kind": "airport", "name": "   ", "lat": 51.5, "lon": -0.1, "source": "wpi", "id": "6"},
        ],
    }


def test_haversine_matches_known_distance():
    # London to Paris is about 343.5 km on a spherical Earth.
    d = ni.haversine_km(*LONDON, *PARIS)
    assert 342.0 < d < 345.0
    assert ni.haversine_km(10.0, 20.0, 10.0, 20.0) == pytest.approx(0.0, abs=1e-9)


def test_ninf_is_registered_with_the_function_registry():
    assert FunctionRegistry.get("NINF") is not None
    assert FunctionRegistry.get("NINF") is NINFFunction


def test_ninf_manifest_is_registered():
    assert REGISTRY.get("NINF").code == "NINF"


def test_nearby_lists_items_inside_radius_nearest_first():
    out = ni.nearby(51.5, -0.12, radius_km=150, dataset=_dataset())
    assert out["status"] == "ok"
    names = [i["name"] for i in out["items"]]
    assert names == ["Near Port", "Edge Airport"]  # Far Port is ~340 km away; Edge Airport is ~144 km
    distances = [i["distance_km"] for i in out["items"]]
    assert distances == sorted(distances)
    assert all(d <= 150 for d in distances)
    assert out["counts"] == {"port": 1, "airport": 1}


def test_invalid_rows_are_skipped_and_counted_not_listed():
    out = ni.nearby(51.5, -0.12, radius_km=150, dataset=_dataset())
    assert out["skipped_rows"] == 3  # out-of-range lat, unknown kind, blank name
    assert all(i["name"] not in ("Bad row", "Unknown kind", "") for i in out["items"])


def test_kinds_without_rows_are_reported_missing_not_zero():
    out = ni.nearby(51.5, -0.12, radius_km=150, dataset=_dataset())
    assert "power_plant" in out["kinds_missing"]
    assert "port" not in out["kinds_missing"]


def test_no_results_is_a_distinct_state_with_a_reason():
    out = ni.nearby(0.0, 0.0, radius_km=50, dataset=_dataset())
    assert out["status"] == "no_results"
    assert out["items"] == []
    assert "50 km" in out["reason"]


def test_missing_dataset_is_named_not_an_empty_list(tmp_path: Path):
    out = ni.nearby(51.5, -0.12, path=tmp_path / "absent.json")
    assert out["status"] == "dataset_missing"
    assert out["items"] == []
    assert out["reason"]


def test_unreadable_dataset_is_named(tmp_path: Path):
    bad = tmp_path / "bad.json"
    bad.write_text("{not json", encoding="utf-8")
    out = ni.nearby(51.5, -0.12, path=bad)
    assert out["status"] == "dataset_invalid"


def test_dataset_is_read_from_a_path_with_attribution(tmp_path: Path):
    f = tmp_path / "ds.json"
    f.write_text(json.dumps(_dataset()), encoding="utf-8")
    out = ni.nearby(51.5, -0.12, radius_km=150, path=f)
    assert out["status"] == "ok"
    assert out["attribution"] == "World Port Index (test) (public domain)"
    assert out["dataset"]["as_of"] == "2026-01-01"


@pytest.mark.parametrize(
    "lat,lon",
    [(None, 0), (0, None), (91, 0), (0, 181), (float("nan"), 0), (True, 0), ("x", 0)],
)
def test_invalid_location_is_rejected(lat, lon):
    out = ni.nearby(lat, lon, dataset=_dataset())
    assert out["status"] == "invalid_location"
    assert out["items"] == []


@pytest.mark.parametrize("radius", [0, -5, 501, True, "abc"])
def test_invalid_radius_is_rejected(radius):
    out = ni.nearby(51.5, -0.12, radius_km=radius, dataset=_dataset())
    assert out["status"] == "invalid_radius"


def test_handler_returns_the_named_state_without_a_dataset(monkeypatch, tmp_path):
    monkeypatch.setattr(ni, "DATASET_PATH", tmp_path / "none.json")
    result = asyncio.run(NINFFunction().execute(lat=51.5, lon=-0.12))
    assert result.data["status"] == "dataset_missing"
    assert result.data["items"] == []
    assert result.warnings


def test_only_unknown_kinds_are_refused_not_widened_to_every_kind():
    out = ni.nearby(51.5, -0.12, radius_km=150, kinds=["bogus"], dataset=_dataset())
    assert out["status"] == "invalid_kinds"
    assert out["items"] == []
    assert "port" in out["reason"]


def test_a_kind_filter_keeps_only_the_requested_kind():
    out = ni.nearby(51.5, -0.12, radius_km=150, kinds=["airport"], dataset=_dataset())
    assert out["status"] == "ok"
    assert [i["kind"] for i in out["items"]] == ["airport"]
