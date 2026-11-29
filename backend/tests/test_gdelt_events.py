"""GDELT 2.0 event export: stamps, parsing, place aggregation and category filter."""

import io
import zipfile

from showme.engine.data_sources.news import gdelt_events as ge


def _row(root, lat, lon, name, mentions="3", added="20261129033000", url="https://example.org/a", g="-4.0", tone="-1.5"):
    cols = [""] * 61
    cols[1] = "20261128"
    cols[28] = root
    cols[30] = g
    cols[31] = mentions
    cols[34] = tone
    cols[52] = name
    cols[56] = lat
    cols[57] = lon
    cols[59] = added
    cols[60] = url
    return cols


def _zip(rows):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as zf:
        zf.writestr("x.export.CSV", "\n".join("\t".join(r) for r in rows))
    return buf.getvalue()


def test_previous_stamps_step_back_15_minutes():
    assert ge.previous_stamps("20261129033000", 3) == ["20261129033000", "20261129031500", "20261129030000"]


def test_parse_and_aggregate_places_by_category():
    rows = ge.parse_export(_zip([
        _row("19", "50.45", "30.52", "Kyiv, Ukraine", mentions="10"),
        _row("18", "50.45", "30.52", "Kyiv, Ukraine", mentions="2", url="https://example.org/b"),
        _row("04", "38.9", "-77.03", "Washington, District of Columbia, United States"),
        _row("14", "", "", "No coordinates"),
        _row("19", "0", "0", "Null island"),
    ]))
    assert len(rows) == 5
    places = ge.aggregate_places(rows)
    assert [p["name"] for p in places][:2] == ["Kyiv, Ukraine", "Washington, District of Columbia, United States"]
    kyiv = places[0]
    assert kyiv["count"] == 2 and kyiv["mentions"] == 12
    assert kyiv["url"] == "https://example.org/a"  # most-mentioned source
    assert kyiv["category"] == "conflict"
    assert kyiv["when_utc"].startswith("2026-11-29T03:30")
    conflict_only = ge.aggregate_places(rows, category="conflict")
    assert [p["name"] for p in conflict_only] == ["Kyiv, Ukraine"]
    assert ge.aggregate_places(rows, category="economy") == []
