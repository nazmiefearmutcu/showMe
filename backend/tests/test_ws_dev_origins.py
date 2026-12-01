"""The websocket origin allowlist honours the same loopback-only dev origins as CORS."""

from showme.server_routes import AppDeps


def test_dev_origins_extend_ws_allowlist_loopback_only(monkeypatch):
    monkeypatch.setenv("SHOWME_DEV_CORS_ORIGINS", "http://127.0.0.1:5199, https://evil.example ,http://localhost:4000/")
    origins = AppDeps().ws_allowed_origins
    assert "http://127.0.0.1:5199" in origins
    assert "http://localhost:4000" in origins
    assert "https://evil.example" not in origins
    assert "tauri://localhost" in origins


def test_no_env_keeps_the_default_allowlist(monkeypatch):
    monkeypatch.delenv("SHOWME_DEV_CORS_ORIGINS", raising=False)
    assert AppDeps().ws_allowed_origins == {
        "tauri://localhost",
        "http://tauri.localhost",
        "http://localhost:5173",
        "http://127.0.0.1:5173",
    }
