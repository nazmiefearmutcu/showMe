"""API-key store for LLM and data providers.

Keys entered in Preferences are kept in the OS credential vault through the
``keyring`` package (Windows Credential Manager, macOS Keychain, Secret
Service on Linux). They are never written to a JSON file, a log line or an
API response: the routes only ever return a masked preview (``••••abcd``).

Resolution order for a provider key:

1. The provider's environment variable (``FRED_API_KEY`` and friends). An
   env var always wins so CI and power users keep their existing setup.
2. The vault entry saved from the Preferences pane.

Only the catalog below is accepted; unknown ids are rejected by the routes.
"""
from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from typing import Any, Protocol

LOG = logging.getLogger("showme.secret_store")

SERVICE = "com.showme.apikeys"
"""Vault service name. Accounts are the catalog ids (``fred``, ``openai``…)."""


class SecretStoreError(RuntimeError):
    """The OS vault is unavailable or refused the operation."""


@dataclass(frozen=True)
class ProviderSpec:
    id: str
    label: str
    kind: str  # "llm" or "data"
    env: str
    # Optional extra env var the provider needs (e.g. ACLED's account email).
    note: str = ""
    # Probe used by the Test button: (url, query params, key param name or None,
    # header name or None). ``None`` means the provider has no safe probe yet.
    probe_url: str | None = None
    probe_params: tuple[tuple[str, str], ...] = ()
    probe_key_param: str | None = None
    probe_key_header: str | None = None
    probe_key_prefix: str = ""  # header auth scheme, e.g. "Bearer "


CATALOG: tuple[ProviderSpec, ...] = (
    ProviderSpec("anthropic", "Anthropic", "llm", "ANTHROPIC_API_KEY"),
    ProviderSpec("openai", "OpenAI", "llm", "OPENAI_API_KEY"),
    ProviderSpec(
        "openai_compatible", "OpenAI-compatible endpoint (optional key)", "llm",
        "SHOWME_OPENAI_COMPAT_KEY",
        note="Local servers such as Ollama or LM Studio need no key.",
    ),
    ProviderSpec(
        "fred", "FRED (St. Louis Fed)", "data", "FRED_API_KEY",
        probe_url="https://api.stlouisfed.org/fred/series",
        probe_params=(("series_id", "GDP"), ("file_type", "json")),
        probe_key_param="api_key",
    ),
    ProviderSpec(
        "finnhub", "Finnhub", "data", "FINNHUB_API_KEY",
        probe_url="https://finnhub.io/api/v1/quote",
        probe_params=(("symbol", "AAPL"),),
        probe_key_param="token",
    ),
    ProviderSpec(
        "alphavantage", "Alpha Vantage", "data", "ALPHAVANTAGE_API_KEY",
        probe_url="https://www.alphavantage.co/query",
        probe_params=(("function", "GLOBAL_QUOTE"), ("symbol", "IBM")),
        probe_key_param="apikey",
    ),
    ProviderSpec(
        "eia", "EIA (US Energy Information)", "data", "EIA_API_KEY",
        probe_url="https://api.eia.gov/v2/",
        probe_key_param="api_key",
    ),
    ProviderSpec(
        "eodhd", "EODHD", "data", "EODHD_API_KEY",
        probe_url="https://eodhd.com/api/user",
        probe_key_param="api_token",
    ),
    ProviderSpec(
        "equibles", "Equibles", "data", "EQUIBLES_API_KEY",
        note="Optional: earnings-call transcripts in TRAN.",
        probe_url="https://api.equibles.com/v1/stocks/AAPL/investor-events",
        probe_params=(("limit", "1"),),
        probe_key_header="Authorization", probe_key_prefix="Bearer ",
    ),
    ProviderSpec(
        "openweathermap", "OpenWeatherMap", "data", "OPENWEATHERMAP_API_KEY",
        probe_url="https://api.openweathermap.org/data/2.5/weather",
        probe_params=(("q", "London"),),
        probe_key_param="appid",
    ),
    ProviderSpec(
        "etherscan", "Etherscan", "data", "ETHERSCAN_API_KEY",
        probe_url="https://api.etherscan.io/api",
        probe_params=(("module", "stats"), ("action", "ethprice")),
        probe_key_param="apikey",
    ),
    ProviderSpec(
        "cryptocompare", "CryptoCompare", "data", "CRYPTOCOMPARE_API_KEY",
        probe_url="https://min-api.cryptocompare.com/data/price",
        probe_params=(("fsym", "BTC"), ("tsyms", "USD")),
        probe_key_param="api_key",
    ),
    ProviderSpec(
        "coingecko", "CoinGecko (optional demo key)", "data", "COINGECKO_API_KEY",
        probe_url="https://api.coingecko.com/api/v3/ping",
        probe_key_header="x-cg-demo-api-key",
    ),
    ProviderSpec("openfigi", "OpenFIGI", "data", "OPENFIGI_API_KEY"),
    ProviderSpec(
        "acled", "ACLED", "data", "SHOWME_ACLED_KEY",
        note="Also needs SHOWME_ACLED_EMAIL in the environment.",
    ),
)

_BY_ID: dict[str, ProviderSpec] = {p.id: p for p in CATALOG}
_BY_ENV: dict[str, ProviderSpec] = {p.env: p for p in CATALOG}


def spec_for(provider_id: str) -> ProviderSpec | None:
    return _BY_ID.get(provider_id)


def spec_for_env(env_name: str) -> ProviderSpec | None:
    return _BY_ENV.get(env_name)


# ── Vault backends ───────────────────────────────────────────────────────


class VaultBackend(Protocol):
    def get(self, account: str) -> str | None: ...
    def set(self, account: str, value: str) -> None: ...
    def delete(self, account: str) -> bool: ...


class KeyringVault:
    """OS credential vault via ``keyring`` (Windows Credential Manager on Windows)."""

    def get(self, account: str) -> str | None:
        try:
            import keyring  # type: ignore
        except ImportError as exc:  # pragma: no cover - dependency is pinned
            raise SecretStoreError("keyring package is not installed") from exc
        try:
            return keyring.get_password(SERVICE, account)
        except Exception as exc:  # noqa: BLE001 — vault errors must not leak secrets
            raise SecretStoreError(f"OS vault read failed: {type(exc).__name__}") from exc

    def set(self, account: str, value: str) -> None:
        try:
            import keyring  # type: ignore
            keyring.set_password(SERVICE, account, value)
        except Exception as exc:  # noqa: BLE001
            raise SecretStoreError(f"OS vault write failed: {type(exc).__name__}") from exc

    def delete(self, account: str) -> bool:
        try:
            import keyring  # type: ignore
        except ImportError as exc:  # pragma: no cover
            raise SecretStoreError("keyring package is not installed") from exc
        try:
            if keyring.get_password(SERVICE, account) is None:
                return False
            keyring.delete_password(SERVICE, account)
            return True
        except Exception as exc:  # noqa: BLE001
            raise SecretStoreError(f"OS vault delete failed: {type(exc).__name__}") from exc


_vault: VaultBackend = KeyringVault()


def set_vault_for_tests(vault: VaultBackend | None) -> None:
    """Swap the vault (tests only). ``None`` restores the OS vault."""
    global _vault
    _vault = vault if vault is not None else KeyringVault()


# ── Public API ───────────────────────────────────────────────────────────


def mask(value: str) -> str:
    """Masked preview that never reveals more than the last four characters."""
    if len(value) <= 8:
        return "••••"
    return "••••" + value[-4:]


def _keychain_value(provider_id: str) -> str | None:
    try:
        raw = _vault.get(provider_id)
    except SecretStoreError as exc:
        LOG.warning("keychain unavailable for %s: %s", provider_id, exc)
        return None
    value = (raw or "").strip()
    return value or None


def resolve_key(provider_id: str) -> tuple[str | None, str | None]:
    """Return ``(key, source)`` where source is ``environment``, ``keychain`` or None."""
    spec = _BY_ID.get(provider_id)
    if spec is None:
        return None, None
    env_val = (os.environ.get(spec.env) or "").strip()
    if env_val:
        return env_val, "environment"
    stored = _keychain_value(provider_id)
    if stored:
        return stored, "keychain"
    return None, None


def resolve_env(env_name: str) -> str:
    """Env-style lookup used by data adapters: env var first, vault second.

    Returns an empty string when neither is set (matching ``os.environ.get(name, "")``).
    """
    env_val = (os.environ.get(env_name) or "").strip()
    if env_val:
        return env_val
    spec = _BY_ENV.get(env_name)
    if spec is None:
        return ""
    return _keychain_value(spec.id) or ""


def save_key(provider_id: str, value: str) -> None:
    if provider_id not in _BY_ID:
        raise KeyError(provider_id)
    cleaned = value.strip()
    if not cleaned:
        raise ValueError("key must not be empty")
    if len(cleaned) > 512 or any(ch.isspace() for ch in cleaned):
        raise ValueError("key must be a single token of at most 512 characters")
    _vault.set(provider_id, cleaned)


def delete_key(provider_id: str) -> bool:
    if provider_id not in _BY_ID:
        raise KeyError(provider_id)
    return _vault.delete(provider_id)


def key_status(provider_id: str) -> dict[str, Any]:
    """Status row for the Preferences pane. Never contains the raw key."""
    spec = _BY_ID[provider_id]
    key, source = resolve_key(provider_id)
    keychain_error: str | None = None
    try:
        stored_in_vault = _vault.get(provider_id) is not None
    except SecretStoreError as exc:
        stored_in_vault = False
        keychain_error = str(exc)
    return {
        "id": spec.id,
        "label": spec.label,
        "kind": spec.kind,
        "env": spec.env,
        "note": spec.note,
        "configured": key is not None,
        "source": source,
        "masked": mask(key) if key else None,
        "stored_in_vault": stored_in_vault,
        "vault_error": keychain_error,
        "testable": spec.probe_url is not None or spec.kind == "llm",
    }


def catalog_ids() -> list[str]:
    return [p.id for p in CATALOG]


# ── MCP server secrets ───────────────────────────────────────────────────
# MCP servers need per-server env and header values (tokens, paths). Each value
# is one vault entry named ``mcp:<server id>:<env|header>:<NAME>``. The MCP
# registry file keeps only the names. The ``mcp:`` prefix keeps these entries
# out of the provider catalog above.

MCP_ACCOUNT_PREFIX = "mcp:"


def _mcp_account(account: str) -> str:
    if not account.startswith(MCP_ACCOUNT_PREFIX) or len(account) > 200:
        raise ValueError("not an MCP secret account")
    return account


def save_mcp_secret(account: str, value: str) -> None:
    """Store one MCP server value in the OS vault. Raises SecretStoreError when the vault refuses."""
    _vault.set(_mcp_account(account), value)


def read_mcp_secret(account: str) -> str | None:
    """The stored MCP value, or None when none is stored. Raises SecretStoreError when the vault is down."""
    return _vault.get(_mcp_account(account))


def delete_mcp_secret(account: str) -> bool:
    """Remove one MCP value; True when something was deleted. Raises SecretStoreError when the vault is down."""
    return _vault.delete(_mcp_account(account))



class LiveVaultKey:
    """Mixin for data adapters: the key is read on every use (env first, then the OS vault).

    A key saved in Preferences therefore applies to the next request without a
    sidecar restart. Subclasses set ``api_key_env`` to the catalog env name.
    Assigning ``api_key`` overrides the lookup (tests and explicit injection).
    """

    _api_key_override: str | None = None

    @property
    def api_key(self) -> str:
        if self._api_key_override is not None:
            return self._api_key_override
        return resolve_env(getattr(self, "api_key_env", None) or "")

    @api_key.setter
    def api_key(self, value: str | None) -> None:
        self._api_key_override = value


__all__ = [
    "CATALOG",
    "ProviderSpec",
    "SecretStoreError",
    "LiveVaultKey",
    "catalog_ids",
    "delete_key",
    "key_status",
    "mask",
    "resolve_env",
    "resolve_key",
    "save_key",
    "save_mcp_secret",
    "read_mcp_secret",
    "delete_mcp_secret",
    "set_vault_for_tests",
    "spec_for",
    "spec_for_env",
]
