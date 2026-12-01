"""Preferences routes: LLM provider/model choice and per-provider API keys.

Keys go to the OS vault and are only ever returned masked. Non-secret LLM
settings are persisted by ``showme.llm_settings``. Provider calls are made
only when the user presses Test or the model list is loaded.
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, FastAPI, HTTPException
from pydantic import BaseModel, Field

from . import AppDeps


class LlmConfigIn(BaseModel):
    provider: str | None = Field(default=None, max_length=32)
    model: str | None = Field(default=None, max_length=128)
    base_url: str | None = Field(default=None, max_length=512)
    temperature: float | None = None
    max_tokens: int | None = None
    system_prompt: str | None = Field(default=None, max_length=4000)
    daily_cap_usd: float | None = None


class LlmTestIn(BaseModel):
    provider: str = Field(max_length=32)
    model: str | None = Field(default=None, max_length=128)
    base_url: str | None = Field(default=None, max_length=512)


class KeyIn(BaseModel):
    value: str = Field(min_length=1, max_length=600)


def _config_payload() -> dict[str, Any]:
    from showme import llm_settings, secret_store

    settings = llm_settings.load()
    llm_rows = [secret_store.key_status(p.id) for p in secret_store.CATALOG if p.kind == "llm"]
    active = next((r for r in llm_rows if r["id"] == settings.provider), None)
    return {
        "settings": settings.to_dict(),
        "providers": llm_rows,
        "active": {
            "provider": settings.provider,
            "model": settings.model,
            "configured": bool(active and (active["configured"] or (settings.provider == "openai_compatible" and bool(settings.base_url)))),
        },
        "limits": {
            "temperature": list(llm_settings.TEMPERATURE_RANGE),
            "max_tokens": list(llm_settings.MAX_TOKENS_RANGE),
            "daily_cap_usd": list(llm_settings.CAP_RANGE),
            "system_prompt_chars": llm_settings.MAX_SYSTEM_PROMPT_CHARS,
        },
        "models_defaults": dict(llm_settings.DEFAULT_MODELS),
    }


def _keys_payload() -> dict[str, Any]:
    from showme import secret_store

    rows = [secret_store.key_status(p.id) for p in secret_store.CATALOG]
    return {"providers": rows, "backend": "os_vault"}


def _spec_or_404(provider_id: str):
    from showme import secret_store

    spec = secret_store.spec_for(provider_id)
    if spec is None:
        raise HTTPException(status_code=404, detail=f"unknown provider: {provider_id}")
    return spec


def register(app: FastAPI, deps: AppDeps) -> None:
    router = APIRouter()

    @router.get("/api/llm/config")
    async def llm_config_get() -> dict[str, Any]:
        return _config_payload()

    @router.put("/api/llm/config")
    async def llm_config_put(body: LlmConfigIn) -> dict[str, Any]:
        from showme import llm_settings

        patch = body.model_dump(exclude_none=True)
        try:
            llm_settings.update(patch)
        except llm_settings.LlmSettingsError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except OSError as exc:
            raise HTTPException(status_code=500, detail=f"could not save settings: {type(exc).__name__}") from exc
        return _config_payload()

    @router.get("/api/llm/models")
    async def llm_models(provider: str, base_url: str | None = None) -> dict[str, Any]:
        from showme import llm_providers, llm_settings

        if provider not in llm_settings.PROVIDERS:
            raise HTTPException(status_code=404, detail=f"unknown provider: {provider}")
        url = base_url if base_url is not None else llm_settings.load().base_url
        return await llm_providers.list_models(provider, base_url=url)

    @router.post("/api/llm/test")
    async def llm_test(body: LlmTestIn) -> dict[str, Any]:
        from showme import llm_providers, llm_settings

        if body.provider not in llm_settings.PROVIDERS:
            raise HTTPException(status_code=404, detail=f"unknown provider: {body.provider}")
        saved = llm_settings.load()
        model = body.model if body.model else (saved.model if saved.provider == body.provider else llm_settings.DEFAULT_MODELS[body.provider])
        base = body.base_url if body.base_url is not None else saved.base_url
        return await llm_providers.test_connection(body.provider, model=model or "", base_url=base)

    @router.get("/api/keys")
    async def keys_get() -> dict[str, Any]:
        return _keys_payload()

    @router.put("/api/keys/{provider_id}")
    async def key_put(provider_id: str, body: KeyIn) -> dict[str, Any]:
        from showme import secret_store

        _spec_or_404(provider_id)
        try:
            secret_store.save_key(provider_id, body.value)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except secret_store.SecretStoreError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        return secret_store.key_status(provider_id)

    @router.delete("/api/keys/{provider_id}")
    async def key_delete(provider_id: str) -> dict[str, Any]:
        from showme import secret_store

        _spec_or_404(provider_id)
        try:
            deleted = secret_store.delete_key(provider_id)
        except secret_store.SecretStoreError as exc:
            raise HTTPException(status_code=503, detail=str(exc)) from exc
        return {"deleted": deleted, "status": secret_store.key_status(provider_id)}

    @router.post("/api/keys/{provider_id}/test")
    async def key_test(provider_id: str) -> dict[str, Any]:
        from showme import llm_providers, llm_settings, secret_store

        spec = _spec_or_404(provider_id)
        if spec.kind == "llm":
            saved = llm_settings.load()
            model = saved.model if saved.provider == provider_id else llm_settings.DEFAULT_MODELS.get(provider_id, "")
            return await llm_providers.test_connection(provider_id, model=model, base_url=saved.base_url)
        result = await llm_providers.probe_data_key(provider_id)
        result["status"] = secret_store.key_status(provider_id)
        return result

    app.include_router(router)


__all__ = ["register"]
