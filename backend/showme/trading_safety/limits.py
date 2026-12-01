"""User-set pre-trade risk limits.

Every numeric limit defaults to ``None`` (OFF). Nothing is enforced until the
user sets it. Blocked symbols and allowed order types default to empty / all.
"""
from __future__ import annotations

from pydantic import BaseModel, ConfigDict, Field, field_validator

from .store import LOCK, SafetyStoreCorrupt, read_json, write_json

LIMITS_FILE = "risk_limits.json"
VALID_ORDER_TYPES = ("market", "limit", "stop", "stop_limit")


class RiskLimits(BaseModel):
    model_config = ConfigDict(extra="forbid")

    max_order_notional: float | None = Field(default=None, gt=0, le=1e12)
    max_position_notional: float | None = Field(
        default=None, gt=0, le=1e12,
        description="Per symbol, per broker account.",
    )
    max_daily_loss: float | None = Field(
        default=None, gt=0, le=1e12,
        description="Loss versus equity at the first observation on the local day.",
    )
    blocked_symbols: list[str] = Field(default_factory=list, max_length=500)
    allowed_order_types: list[str] | None = None
    queue_automated_orders: bool = Field(
        default=False,
        description="Hold bot/agent/workflow orders for human approval. Opt-in so live bots keep their behaviour until the user turns it on.",
    )
    queue_expiry_seconds: int = Field(default=300, ge=30, le=86400)
    approval_price_tolerance_pct: float = Field(default=1.0, gt=0, le=50)

    @field_validator("blocked_symbols")
    @classmethod
    def _normalise_symbols(cls, value: list[str]) -> list[str]:
        out: list[str] = []
        for raw in value:
            sym = str(raw).strip().upper()
            if not sym:
                raise ValueError("blocked symbol must not be empty")
            if len(sym) > 32:
                raise ValueError(f"blocked symbol too long: {sym[:40]}")
            if sym not in out:
                out.append(sym)
        return out

    @field_validator("allowed_order_types")
    @classmethod
    def _normalise_types(cls, value: list[str] | None) -> list[str] | None:
        if value is None:
            return None
        out: list[str] = []
        for raw in value:
            kind = str(raw).strip().lower()
            if kind not in VALID_ORDER_TYPES:
                raise ValueError(
                    f"unknown order type '{kind}' (allowed: {', '.join(VALID_ORDER_TYPES)})"
                )
            if kind not in out:
                out.append(kind)
        return out

    def numeric_limits_set(self) -> bool:
        return any(
            v is not None
            for v in (self.max_order_notional, self.max_position_notional, self.max_daily_loss)
        )

    def needs_reference_price(self) -> bool:
        return self.max_order_notional is not None or self.max_position_notional is not None


def load_limits() -> RiskLimits:
    """Return the stored limits, or the all-OFF defaults when none were saved.

    Raises :class:`SafetyStoreCorrupt` when the file exists but is invalid.
    """
    with LOCK:
        data = read_json(LIMITS_FILE, None)
    if data is None:
        return RiskLimits()
    try:
        return RiskLimits.model_validate(data)
    except Exception as exc:  # noqa: BLE001
        raise SafetyStoreCorrupt(f"{LIMITS_FILE} is invalid: {exc}") from exc


def save_limits(limits: RiskLimits) -> RiskLimits:
    with LOCK:
        write_json(LIMITS_FILE, limits.model_dump())
    return limits
