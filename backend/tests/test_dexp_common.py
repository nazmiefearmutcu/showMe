"""Data Explorer plumbing: period and number parsing, gaps, frequency, cache TTL."""

from __future__ import annotations

import asyncio
import json


import pytest

from showme.engine.data_sources.macro.explorer import common


@pytest.fixture(autouse=True)
def _isolated_cache():
    common.clear_cache()
    yield
    common.clear_cache()


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("2024-03-15", "2024-03-15"),
        ("2024-01", "2024-01-01"),
        ("2024M02", "2024-02-01"),
        ("2024Q3", "2024-07-01"),
        ("2024-Q4", "2024-10-01"),
        ("2024-S2", "2024-07-01"),
        ("2024", "2024-01-01"),
        ("15/03/2024", "2024-03-15"),
        ("2020 JAN", "2020-01-01"),
        ("2020 Q2", "2020-04-01"),
        ("", None),
        (None, None),
        ("not a date", None),
        ("2024-13", None),
        ("2024-02-30", None),
    ],
)
def test_parse_period_maps_known_labels_and_refuses_the_rest(raw, expected):
    assert common.parse_period(raw) == expected


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        (1.5, 1.5),
        ("2.25", 2.25),
        ("11,50", 11.5),
        ("-", None),
        ("..", None),
        ("NA", None),
        ("", None),
        (None, None),
        (True, None),
        ("nan", None),
        (float("inf"), None),
        ("1,234.5", None),
    ],
)
def test_to_number_never_turns_a_marker_into_a_value(raw, expected):
    assert common.to_number(raw) == expected


def test_clean_rows_sorts_keeps_gaps_and_counts_unreadable_dates():
    observations, dropped = common.clean_rows(
        [("2024-02", "3.0"), ("garbage", "9"), ("2024-01", "-"), ("2024-03", 4)]
    )
    assert observations == [
        {"date": "2024-01-01", "value": None},
        {"date": "2024-02-01", "value": 3.0},
        {"date": "2024-03-01", "value": 4.0},
    ]
    assert dropped == 1


def test_missing_value_is_none_not_zero():
    observations, _ = common.clean_rows([("2024-01", None), ("2024-02", "0")])
    assert observations[0]["value"] is None
    assert observations[1]["value"] == 0.0


@pytest.mark.parametrize(
    ("dates", "expected"),
    [
        (["2024-01-01", "2024-01-02", "2024-01-03"], "daily"),
        (["2024-01-05", "2024-01-12", "2024-01-19"], "weekly"),
        (["2024-01-01", "2024-02-01", "2024-03-01"], "monthly"),
        (["2024-01-01", "2024-04-01", "2024-07-01"], "quarterly"),
        (["2020-01-01", "2021-01-01", "2022-01-01"], "annual"),
        (["2024-01-01"], None),
    ],
)
def test_infer_frequency_from_median_gap(dates, expected):
    observations = [{"date": day, "value": 1.0} for day in dates]
    assert common.infer_frequency(observations) == expected


def test_normalise_frequency_maps_provider_words():
    assert common.normalise_frequency("Monthly") == "monthly"
    assert common.normalise_frequency("A") == "annual"
    assert common.normalise_frequency("Q") == "quarterly"
    assert common.normalise_frequency("weird") is None
    assert common.normalise_frequency(None) is None


def test_build_series_has_the_normalised_shape():
    series, dropped = common.build_series(
        series_id="X/Y/Z",
        title=None,
        unit="",
        frequency=None,
        source="test",
        rows=[("2024-01", "1"), ("2024-02", "2")],
    )
    assert set(series) == {"id", "title", "unit", "frequency", "source", "observations"}
    assert series["title"] == "X/Y/Z"
    assert series["unit"] is None
    assert series["frequency"] == "monthly"
    assert dropped == 0


def test_cache_returns_fresh_payload_and_expires(monkeypatch):
    common.cache_save("unit", {"k": 1}, {"v": 42})
    assert common.cache_load("unit", {"k": 1}, ttl_s=3600) == {"v": 42}
    assert common.cache_load("unit", {"k": 2}, ttl_s=3600) is None
    real_time = common.time.time
    monkeypatch.setattr(common.time, "time", lambda: real_time() + 7200)
    assert common.cache_load("unit", {"k": 1}, ttl_s=3600) is None


def test_corrupt_cache_entry_is_a_miss():
    path = common._cache_file("unit", {"k": "bad"})
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("{not json", encoding="utf-8")
    assert common.cache_load("unit", {"k": "bad"}, ttl_s=3600) is None


def test_cached_stores_only_usable_payloads():
    calls = {"n": 0}

    async def fetch():
        calls["n"] += 1
        return {"status": "error"}

    def run():
        return asyncio.run(
            common.cached("unit-usable", {"q": 1}, 3600, fetch, usable=lambda v: v.get("status") == "ok")
        )

    first, from_cache = run()
    assert first == {"status": "error"} and from_cache is False
    run()
    assert calls["n"] == 2, "an unusable payload must not be cached"


def test_cached_reuses_usable_payload():
    calls = {"n": 0}

    async def fetch():
        calls["n"] += 1
        return {"status": "ok"}

    async def twice():
        await common.cached("unit-reuse", {"q": 2}, 3600, fetch, usable=lambda v: True)
        return await common.cached("unit-reuse", {"q": 2}, 3600, fetch, usable=lambda v: True)

    _, from_cache = asyncio.run(twice())
    assert from_cache is True
    assert calls["n"] == 1


def test_cache_file_name_never_contains_the_key_text():
    path = common._cache_file("fred", {"id": "DGS10", "api_key": "SECRET123"})
    assert "SECRET123" not in path.name
    assert json.dumps(path.name)


def test_valid_code_rejects_injection_shaped_input():
    with pytest.raises(common.ProviderError) as info:
        common.valid_code("../etc", r"[A-Za-z0-9_]+", "code")
    assert info.value.state == "input_error"
    assert common.valid_code("ABC_1", r"[A-Za-z0-9_]+", "code") == "ABC_1"


