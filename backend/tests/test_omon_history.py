"""OMON local history store: round-trip, intraday throttle, per-expiry IV, corruption."""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone

from showme.engine.functions.derivative import omon_history as hist


def _now(minutes: int = 0) -> datetime:
    base = datetime(2026, 11, 27, 14, 0, tzinfo=timezone.utc)
    return base + timedelta(minutes=minutes)


def _strikes():
    return {100.0: [10, 20, 1.5, 2.5], 105.0: [5, None, 0.5, None]}


def test_record_and_read_back_daily_and_prior_strikes(tmp_path):
    path = tmp_path / "h.json"
    written = hist.record_snapshot(
        "AAA", "2026-12-18", now=_now(), spot=100.0, atm_iv=0.25,
        strikes=_strikes(), live=True, path=path,
    )
    assert written == {"daily": True, "intraday": True}
    # The prior-day lookup excludes today, so a same-day read finds nothing.
    assert hist.prior_strikes("AAA", "2026-12-18", "2026-11-27", path=path) is None
    prior = hist.prior_strikes("AAA", "2026-12-18", "2026-11-28", path=path)
    assert prior is not None
    day, strikes = prior
    assert day == "2026-11-27"
    assert strikes[100.0] == [10, 20, 1.5, 2.5]
    assert strikes[105.0] == [5, None, 0.5, None]  # a null stays null


def test_intraday_points_are_throttled_to_the_minimum_gap(tmp_path):
    path = tmp_path / "h.json"
    first = hist.record_snapshot("AAA", "2026-12-18", now=_now(0), spot=100.0,
                                 atm_iv=0.2, strikes=_strikes(), live=True, path=path)
    too_soon = hist.record_snapshot("AAA", "2026-12-18", now=_now(1), spot=100.0,
                                    atm_iv=0.2, strikes=_strikes(), live=True, path=path)
    later = hist.record_snapshot("AAA", "2026-12-18", now=_now(6), spot=101.0,
                                 atm_iv=0.2, strikes=_strikes(), live=True, path=path)
    assert first["intraday"] is True
    assert too_soon["intraday"] is False
    assert later["intraday"] is True
    points = hist.intraday_points("AAA", "2026-12-18", "2026-11-27", path=path)
    assert len(points) == 2
    assert points[-1]["spot"] == 101.0


def test_stale_chain_updates_daily_but_never_intraday(tmp_path):
    path = tmp_path / "h.json"
    written = hist.record_snapshot("AAA", "2026-12-18", now=_now(), spot=100.0,
                                   atm_iv=0.2, strikes=_strikes(), live=False, path=path)
    assert written == {"daily": True, "intraday": False}
    assert hist.intraday_points("AAA", "2026-12-18", "2026-11-27", path=path) == []


def test_empty_strikes_writes_nothing(tmp_path):
    path = tmp_path / "h.json"
    written = hist.record_snapshot("AAA", "2026-12-18", now=_now(), spot=100.0,
                                   atm_iv=0.2, strikes={}, live=True, path=path)
    assert written == {"daily": False, "intraday": False}
    assert not path.exists()


def test_iv_history_is_kept_per_expiry(tmp_path):
    path = tmp_path / "h.json"
    hist.record_snapshot("AAA", "2026-12-18", now=_now(), spot=100.0,
                         atm_iv=0.30, strikes=_strikes(), live=True, path=path)
    hist.record_snapshot("AAA", "2027-01-15", now=_now(), spot=100.0,
                         atm_iv=0.45, strikes=_strikes(), live=True, path=path)
    dec = hist.daily_atm_iv("AAA", "2026-12-18", path=path)
    jan = hist.daily_atm_iv("AAA", "2027-01-15", path=path)
    assert dec == [("2026-11-27", 0.30)]
    assert jan == [("2026-11-27", 0.45)]
    assert hist.first_recorded_day("AAA", "2027-01-15", path=path) == "2026-11-27"
    assert hist.first_recorded_day("AAA", "2027-02-19", path=path) is None


def test_corrupt_file_is_quarantined_not_overwritten(tmp_path):
    path = tmp_path / "h.json"
    path.write_text("{not json", encoding="utf-8")
    assert hist.daily_atm_iv("AAA", "2026-12-18", path=path) == []
    assert (tmp_path / "h.corrupt.json").exists()


def test_file_structure_is_plain_json(tmp_path):
    path = tmp_path / "h.json"
    hist.record_snapshot("aaa", "2026-12-18", now=_now(), spot=100.0,
                         atm_iv=0.2, strikes=_strikes(), live=True, path=path)
    doc = json.loads(path.read_text(encoding="utf-8"))
    assert "AAA" in doc["underliers"]  # symbols are stored upper-case
    assert doc["underliers"]["AAA"]["daily"]["2026-11-27"]["expiries"]["2026-12-18"]["atm_iv"] == 0.2


def test_stale_chain_is_filed_under_its_trading_day_not_the_fetch_day(tmp_path):
    # A last-session chain fetched on 2026-11-27 describes 2026-11-24.
    path = tmp_path / "h.json"
    written = hist.record_snapshot(
        "AAA", "2026-12-18", now=_now(), spot=100.0, atm_iv=0.25,
        strikes=_strikes(), live=False, day="2026-11-24", path=path,
    )
    assert written == {"daily": True, "intraday": False}
    doc = json.loads(path.read_text(encoding="utf-8"))
    assert list(doc["underliers"]["AAA"]["daily"]) == ["2026-11-24"]
    assert doc["underliers"]["AAA"]["intraday"] == {}
    # No entry exists for the fetch day, so today cannot rank against stale data.
    assert hist.prior_strikes("AAA", "2026-12-18", "2026-11-28", path=path)[0] == "2026-11-24"


def test_identical_repoll_does_not_rewrite_the_history_file(tmp_path, monkeypatch):
    path = tmp_path / "h.json"
    saves: list[int] = []
    real_save = hist._save

    def counting_save(doc, target=None):
        saves.append(1)
        real_save(doc, target)

    monkeypatch.setattr(hist, "_save", counting_save)
    hist.record_snapshot("AAA", "2026-12-18", now=_now(0), spot=100.0, atm_iv=0.2,
                         strikes=_strikes(), live=False, path=path)
    assert len(saves) == 1
    # Same chain again, not live: nothing changed, so no rewrite.
    hist.record_snapshot("AAA", "2026-12-18", now=_now(2), spot=100.0, atm_iv=0.2,
                         strikes=_strikes(), live=False, path=path)
    assert len(saves) == 1
    # A new strike value is a real change and is saved.
    changed = {100.0: [11, 20, 1.5, 2.5], 105.0: [5, None, 0.5, None]}
    hist.record_snapshot("AAA", "2026-12-18", now=_now(4), spot=100.0, atm_iv=0.2,
                         strikes=changed, live=False, path=path)
    assert len(saves) == 2
