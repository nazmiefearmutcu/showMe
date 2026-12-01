"""AI extras routes: untrusted-text guard, compliance check, prompt optimiser.

* POST /api/ai/guard            -> strip instruction-like text, flag advice wording
* POST /api/ai/optimize-prompt  -> checklist (lite) or checklist + LLM rewrite (deep)

Neither route is a data source. The guard is offline. The optimiser calls a
model only in deep mode and only when a key is configured; it is cost-capped
through the shared ledger. Nothing here sends a query.
"""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, FastAPI, HTTPException

from . import AppDeps

MAX_GUARD_CHARS = 200_000
MAX_DRAFT_CHARS = 2_000
GUARD_KINDS = ("attachment", "query", "tool_output")


def register(app: FastAPI, deps: AppDeps) -> None:  # noqa: ARG001 - uniform signature
    from showme.assistant import guardrails, prompt_optimizer

    router = APIRouter()

    @router.post("/api/ai/guard")
    async def guard(payload: dict[str, Any] | None = None) -> dict[str, Any]:
        body = payload or {}
        text = body.get("text")
        if not isinstance(text, str):
            raise HTTPException(status_code=400, detail="text must be a string")
        if len(text) > MAX_GUARD_CHARS:
            raise HTTPException(status_code=413, detail="text is too large to guard")
        kind = str(body.get("kind") or "attachment")
        if kind not in GUARD_KINDS:
            raise HTTPException(status_code=400, detail=f"kind must be one of {', '.join(GUARD_KINDS)}")
        report = guardrails.scan_untrusted(text)
        advice = (
            guardrails.compliance_decision(text)
            if kind == "query"
            else guardrails.ComplianceDecision(advice_request=False)
        )
        return {
            "kind": kind,
            **report.to_dict(),
            "advice_request": advice.advice_request,
            "compliance_message": advice.message,
        }

    @router.post("/api/ai/optimize-prompt")
    async def optimize_prompt(payload: dict[str, Any] | None = None) -> dict[str, Any]:
        body = payload or {}
        draft = body.get("draft")
        if not isinstance(draft, str):
            raise HTTPException(status_code=400, detail="draft must be a string")
        if len(draft) > MAX_DRAFT_CHARS:
            raise HTTPException(status_code=413, detail=f"draft is limited to {MAX_DRAFT_CHARS} characters")
        mode = str(body.get("mode") or "lite").lower()
        if mode not in ("lite", "deep"):
            raise HTTPException(status_code=400, detail="mode must be 'lite' or 'deep'")
        result = await prompt_optimizer.optimize(draft, mode=mode)
        return result.to_dict()

    app.include_router(router)
