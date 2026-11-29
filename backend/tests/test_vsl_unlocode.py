"""UN/LOCODE catalogue reader: coordinate parsing, port filtering, search and destination resolution.

The catalogue is a user-supplied CSV, so every test writes its own small file into a temp folder.
No network is touched.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from showme.engine.data_sources.maritime import unlocode

CSV_ROWS = "\n".join(
    [
        ",NL,RTM,Rotterdam,Rotterdam,ZH,1-----3,AF,0101,,5155N 00430E,",
        ",NL,AMS,Amsterdam,Amsterdam,NH,1-----3,AF,0101,,5222N 00454E,",
        ",SE,GOT,Göteborg,Goteborg,O,1-----3,AF,,,5742N 01158E,",
        ",DE,HAM,Hamburg,Hamburg,HH,1-----3,AF,,,5332N 00957E,",
        ",NL,XXX,Dry Inland Stop,Dry Inland Stop,,2-----,AI,,,5000N 00500E,",
        ",NL,ROT,Rotterdam Anchorage,Rotterdam Anchorage,,1-----3,AF,,,,",
    ]
)


@pytest.fixture
def catalogue(tmp_path: Path) -> Path:
    path = tmp_path / "unlocode_loc.csv"
    path.write_text(CSV_ROWS + "\n", encoding="utf-8")
    return path


def test_parse_coordinates_reads_north_east_and_south_west_and_rejects_garbage():
    assert unlocode.parse_coordinates("5155N 00430E") == (51.916667, 4.5)
    assert unlocode.parse_coordinates("3300S 07030W") == (-33.0, -70.5)
    assert unlocode.parse_coordinates("") is None
    assert unlocode.parse_coordinates(None) is None
    assert unlocode.parse_coordinates("garbage") is None


def test_normalise_code_accepts_spaced_and_lower_case_codes():
    assert unlocode.normalise_code("nl rtm") == "NLRTM"
    assert unlocode.normalise_code("NLRTM") == "NLRTM"
    assert unlocode.normalise_code("Rotterdam") is None


def test_status_names_the_missing_file_and_its_path(tmp_path: Path):
    status = unlocode.status(path=tmp_path / "absent.csv")
    assert status["status"] == "not_installed"
    assert "absent.csv" in status["reason"]


def test_status_counts_port_rows_only(catalogue: Path):
    status = unlocode.status(path=catalogue)
    assert status["status"] == "configured"
    # NLXXX has a rail function (2) and is excluded; the anchorage has no coordinates but is still a port row.
    assert status["ports"] == 5


def test_search_matches_code_and_name_and_skips_ports_without_coordinates(catalogue: Path):
    codes = [r["locode"] for r in unlocode.search("rott", path=catalogue)]
    assert "NLRTM" in codes
    assert "NLROT" not in codes  # no coordinates: cannot be pinned
    assert unlocode.search("NLRTM", path=catalogue)[0]["locode"] == "NLRTM"
    assert unlocode.search("goteborg", path=catalogue)[0]["name"] == "Göteborg"
    assert unlocode.search("   ", path=catalogue) == []
    assert unlocode.search("Dry Inland", path=catalogue) == []  # rail function, not a port


def test_resolve_destination_uses_a_locode_token_or_an_exact_name(catalogue: Path):
    assert unlocode.resolve_destination("NL RTM", path=catalogue)["locode"] == "NLRTM"
    assert unlocode.resolve_destination("HAMBURG", path=catalogue)["locode"] == "DEHAM"
    assert unlocode.resolve_destination("SINGAPORE", path=catalogue) is None
    assert unlocode.resolve_destination(None, path=catalogue) is None


def test_missing_file_yields_no_search_results_and_no_resolution(tmp_path: Path):
    absent = tmp_path / "none.csv"
    assert unlocode.search("rotterdam", path=absent) == []
    assert unlocode.resolve_destination("NLRTM", path=absent) is None


def test_header_row_is_honoured_when_present(tmp_path: Path):
    path = tmp_path / "with_header.csv"
    path.write_text(
        "Ch,Country,Location,Name,NameWoDiacritics,SubDiv,Function,Status,Date,IATA,Coordinates,Remarks\n"
        ",BE,ANR,Antwerpen,Antwerpen,VLG,1-----3,AF,,,5113N 00424E,\n",
        encoding="utf-8",
    )
    assert unlocode.search("antwerp", path=path)[0]["locode"] == "BEANR"


def test_unreadable_file_is_reported_and_never_raised(tmp_path: Path):
    path = tmp_path / "unlocode_loc.csv"
    path.write_bytes(b"\xff\xfe\x81 not a text file \x80\x81\n")
    status = unlocode.status(path=path)
    assert status["status"] == "unreadable"
    assert "could not be read" in status["reason"]
    assert unlocode.search("rotterdam", path=path) == []
    assert unlocode.resolve_destination("NLRTM", path=path) is None


def test_ports_without_coordinates_do_not_resolve_by_code_or_name(catalogue: Path):
    assert unlocode.resolve_destination("NLROT", path=catalogue) is None
    assert unlocode.resolve_destination("ROTTERDAM ANCHORAGE", path=catalogue) is None
