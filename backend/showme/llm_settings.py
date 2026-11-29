"""Non-secret LLM configuration: active provider, model, sampling and cap.

Stored as JSON under ``<app_home>/state/llm_settings.json``. API keys are
never stored here; they live in the OS vault (see ``secret_store``).
"""
from __future__ import annotations

import json
import logging
import math
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

LOG = logging.getLogger("showme.llm_settings")

PROVIDERS: tuple[str, ...] = ("anthropic", "openai", "openai_compatible")
DEFAULT_MODELS: dict[str, str] = {
    "anthropic": "claude-haiku-4-5",
    "openai": "gpt-4o-mini",
    "openai_compatible": "",
}
DEFAULT_SYSTEM_PROMPT = ""
MAX_SYSTEM_PROMPT_CHARS = 2000
MAX_TOKENS_RANGE = (1, 8192)
TEMPERATURE_RANGE = (0.0, 2.0)
CAP_RANGE = (0.0, 1000.0)


class LlmSettingsError(ValueError):
    """Validation failure with a message safe to show the user."""


@dataclass(frozen=True)
class LlmSettings:
    provider: str = "anthropic"
    model: str = DEFAULT_MODELS["anthropic"]
    base_url: str = ""
    temperature: float = 0.0
    max_tokens: int = 512
    system_prompt: str = field(default=DEFAULT_SYSTEM_PROMPT)
    daily_cap_usd: float = 1.0

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def default_settings_path() -> Path:
    from .app_paths import state_path

    return state_path("llm_settings.json")


def validate(raw: dict[str, Any], *, base: LlmSettings | None = None) -> LlmSettings:
    """Merge ``raw`` over ``base`` and validate. Raises ``LlmSettingsError``."""
    current = base or LlmSettings()
    given = {k: v for k, v in raw.items() if v is not None}
    merged: dict[str, Any] = {**current.to_dict(), **given}

    provider = str(merged["provider"]).strip()
    if provider not in PROVIDERS:
        raise LlmSettingsError(f"unknown provider: {provider or '(empty)'}")
    if provider != current.provider and "model" not in given:
        # Switching provider without naming a model resets it to that provider's default.
        merged["model"] = DEFAULT_MODELS[provider]

    model = str(merged.get("model") or "").strip()
    if len(model) > 128:
        raise LlmSettingsError("model name is too long")
    if not model:
        if provider == "openai_compatible":
            raise LlmSettingsError("choose a model for the OpenAI-compatible endpoint")
        model = DEFAULT_MODELS[provider]

    base_url = str(merged.get("base_url") or "").strip().rstrip("/")
    if provider == "openai_compatible":
        parsed = urlparse(base_url)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            raise LlmSettingsError("base URL must start with http:// or https:// (e.g. http://localhost:11434/v1)")
    else:
        base_url = ""

    try:
        temperature = float(merged["temperature"])
        max_tokens = int(merged["max_tokens"])
        cap = float(merged["daily_cap_usd"])
    except (TypeError, ValueError) as exc:
        raise LlmSettingsError("temperature, max tokens and daily cap must be numbers") from exc
    if not math.isfinite(temperature) or not (TEMPERATURE_RANGE[0] <= temperature <= TEMPERATURE_RANGE[1]):
        raise LlmSettingsError("temperature must be between 0 and 2")
    if not (MAX_TOKENS_RANGE[0] <= max_tokens <= MAX_TOKENS_RANGE[1]):
        raise LlmSettingsError("max tokens must be between 1 and 8192")
    if not math.isfinite(cap) or not (CAP_RANGE[0] <= cap <= CAP_RANGE[1]):
        raise LlmSettingsError("daily cap must be between 0 and 1000 USD")

    system_prompt = str(merged.get("system_prompt") or "")
    if len(system_prompt) > MAX_SYSTEM_PROMPT_CHARS:
        raise LlmSettingsError(f"system prompt is longer than {MAX_SYSTEM_PROMPT_CHARS} characters")

    return LlmSettings(
        provider=provider,
        model=model,
        base_url=base_url,
        temperature=round(temperature, 3),
        max_tokens=max_tokens,
        system_prompt=system_prompt,
        daily_cap_usd=round(cap, 4),
    )


def load(path: Path | None = None) -> LlmSettings:
    """Read saved settings; any corruption falls back to defaults (never raises)."""
    target = path or default_settings_path()
    try:
        if not target.exists():
            return LlmSettings()
        blob = json.loads(target.read_text(encoding="utf-8"))
        if not isinstance(blob, dict):
            return LlmSettings()
        return validate(blob)
    except (OSError, ValueError) as exc:
        LOG.warning("llm settings unreadable, using defaults: %s", exc)
        return LlmSettings()


def save(settings: LlmSettings, path: Path | None = None) -> None:
    target = path or default_settings_path()
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_suffix(".tmp")
    tmp.write_text(json.dumps(settings.to_dict(), indent=2, ensure_ascii=False), encoding="utf-8")
    tmp.replace(target)


def update(patch: dict[str, Any], path: Path | None = None) -> LlmSettings:
    """Validate ``patch`` over the saved settings and persist the result."""
    current = load(path)
    new = validate(patch, base=current)
    save(new, path)
    return new


__all__ = [
    "DEFAULT_MODELS",
    "LlmSettings",
    "LlmSettingsError",
    "PROVIDERS",
    "load",
    "save",
    "update",
    "validate",
]
