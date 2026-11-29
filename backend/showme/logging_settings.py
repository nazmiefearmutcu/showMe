"""Logging settings: one global level, per-logger overrides, JSON lines or text.

Settings live in ``<runtime>/logging_settings.json`` and are re-applied to the
running process at once through ``logging_setup.configure_logging``, which
replaces the handlers it installed before (so a change never duplicates
output). Only the level, the logger names and the format are user settings;
nothing here reads or writes log content.
"""

from __future__ import annotations

import json
import logging
import re
from pathlib import Path
from typing import Any

from showme.app_paths import runtime_path

LEVELS: tuple[str, ...] = ("debug", "info", "warning", "error")
MAX_OVERRIDES = 50
_TAG = re.compile(r"^[a-z0-9_]+(\.[a-z0-9_]+)*$")

DEFAULT_SETTINGS: dict[str, Any] = {"level": "info", "tags": {}, "json": False}


class LoggingSettingsError(ValueError):
    """A settings value the user typed is not acceptable."""


def settings_path() -> Path:
    return runtime_path("logging_settings.json")


def validate(raw: Any) -> dict[str, Any]:
    """Return a clean settings dict or raise LoggingSettingsError with the reason."""
    if not isinstance(raw, dict):
        raise LoggingSettingsError("settings must be an object")
    level = str(raw.get("level", DEFAULT_SETTINGS["level"])).lower()
    if level not in LEVELS:
        raise LoggingSettingsError(f"level must be one of {', '.join(LEVELS)}")
    tags_raw = raw.get("tags", {})
    if not isinstance(tags_raw, dict):
        raise LoggingSettingsError("tags must map logger names to levels")
    if len(tags_raw) > MAX_OVERRIDES:
        raise LoggingSettingsError(f"at most {MAX_OVERRIDES} per-logger overrides")
    tags: dict[str, str] = {}
    for name, lvl in tags_raw.items():
        if not isinstance(name, str) or not _TAG.match(name) or len(name) > 80:
            raise LoggingSettingsError(f"logger name {name!r} is not valid")
        lvl_s = str(lvl).lower()
        if lvl_s not in LEVELS:
            raise LoggingSettingsError(f"level for {name} must be one of {', '.join(LEVELS)}")
        tags[name] = lvl_s
    json_lines = raw.get("json", False)
    if not isinstance(json_lines, bool):
        raise LoggingSettingsError("json must be true or false")
    return {"level": level, "tags": tags, "json": json_lines}


def load() -> dict[str, Any]:
    """Saved settings, or the defaults when none are saved or the file is unreadable."""
    path = settings_path()
    if not path.exists():
        return dict(DEFAULT_SETTINGS, tags={})
    try:
        return validate(json.loads(path.read_text(encoding="utf-8")))
    except (OSError, ValueError, LoggingSettingsError):
        return dict(DEFAULT_SETTINGS, tags={})


def save(raw: Any) -> dict[str, Any]:
    clean = validate(raw)
    path = settings_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(clean, indent=2), encoding="utf-8")
    tmp.replace(path)
    return clean


def apply(settings: dict[str, Any]) -> None:
    """Make the running process use ``settings`` now."""
    from showme.logging_setup import configure_logging

    configure_logging(settings["level"], json_lines=bool(settings["json"]))
    for name in list(_applied_tags()):
        if name not in settings["tags"]:
            logging.getLogger(name).setLevel(logging.NOTSET)
    for name, lvl in settings["tags"].items():
        logging.getLogger(name).setLevel(getattr(logging, lvl.upper()))
    _remember_tags(settings["tags"])


_TAGS_APPLIED: set[str] = set()


def _applied_tags() -> set[str]:
    return set(_TAGS_APPLIED)


def _remember_tags(tags: dict[str, str]) -> None:
    _TAGS_APPLIED.clear()
    _TAGS_APPLIED.update(tags)


def status() -> dict[str, Any]:
    """What the settings pane shows: the settings, the log folder and the current file size."""
    from showme.logging_setup import _resolve_log_dir

    log_dir = _resolve_log_dir()
    current = log_dir / "sidecar.log" if log_dir else None
    size = current.stat().st_size if current is not None and current.exists() else None
    return {
        "settings": load(),
        "levels": list(LEVELS),
        "log_dir": str(log_dir) if log_dir else None,
        "current_file": str(current) if current else None,
        "current_file_bytes": size,
        "effective_root_level": logging.getLevelName(logging.getLogger().level).lower(),
    }


__all__ = ["DEFAULT_SETTINGS", "LEVELS", "LoggingSettingsError", "apply", "load", "save", "status", "validate"]
