"""Coordinates on awareness news rows: passed through when the record carries them, never guessed."""

from showme.engine.data_sources.awareness.mapping import news_row


def _item(**extra):
    base = {"id": "n1", "title": "Port strike", "published_at": "2026-11-28T10:00:00Z"}
    base.update(extra)
    return base


def test_coordinates_pass_through_when_the_record_carries_them():
    row = news_row(_item(lat=41.01, lon=28.97))
    assert row["lat"] == 41.01
    assert row["lon"] == 28.97


def test_missing_coordinates_are_null_not_zero():
    row = news_row(_item())
    assert row["lat"] is None
    assert row["lon"] is None


def test_out_of_range_booleans_and_strings_are_rejected():
    assert news_row(_item(lat=120.0, lon=10.0))["lat"] is None
    assert news_row(_item(lat=True, lon=False))["lat"] is None
    assert news_row(_item(lat="41.0", lon="29.0"))["lon"] is None
    assert news_row(_item(lat=float("nan"), lon=179.0))["lat"] is None
    assert news_row(_item(lat=10.0, lon=-181.0))["lon"] is None
