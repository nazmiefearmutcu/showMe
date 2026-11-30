

def test_statcan_lockdown_409_names_the_daily_window():
    """WDS locks tables from midnight to 8:30 a.m. Eastern; a 409 then is named, not a bare code."""
    from showme.engine.data_sources.macro.explorer import common

    err = common._state_for_status("www150.statcan.gc.ca", 409)
    assert err is not None
    assert err.state == "provider_unavailable"
    assert "midnight to 8:30 a.m. Eastern" in err.message
    other = common._state_for_status("api.example.org", 409)
    assert other is not None and "answered HTTP 409" in other.message
