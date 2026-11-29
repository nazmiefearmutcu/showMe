"""Token cost estimates for model calls the app makes on the user's own key.

Prices are USD per million tokens from a small reference table. The table is a
snapshot, not a live feed: it carries its vintage, and a model that is not in it
gets a token estimate with no dollar figure rather than a guessed price. Callers
must show the vintage next to any dollar amount.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any

PRICE_VINTAGE = "2025-10 reference list prices (check the provider's pricing page)"

# (provider, model) -> (input USD per 1M tokens, output USD per 1M tokens)
PRICES_USD_PER_MTOK: dict[tuple[str, str], tuple[float, float]] = {
    ("anthropic", "claude-haiku-4-5"): (1.00, 5.00),
    ("anthropic", "claude-sonnet-4-5"): (3.00, 15.00),
    ("anthropic", "claude-opus-4-1"): (15.00, 75.00),
    ("openai", "gpt-4o-mini"): (0.15, 0.60),
    ("openai", "gpt-4o"): (2.50, 10.00),
    ("openai", "gpt-4.1-mini"): (0.40, 1.60),
}

# Characters per token used for the input estimate. Four characters per token is the
# usual rough rule for English and code; it is an estimate, labelled as one.
CHARS_PER_TOKEN = 4.0


@dataclass(frozen=True)
class CostEstimate:
    provider: str
    model: str
    input_tokens_est: int
    output_tokens_max: int
    price_known: bool
    usd_per_mtok_input: float | None
    usd_per_mtok_output: float | None
    estimated_usd: float | None
    price_vintage: str | None

    def as_dict(self) -> dict[str, Any]:
        return {
            "provider": self.provider,
            "model": self.model,
            "input_tokens_est": self.input_tokens_est,
            "output_tokens_max": self.output_tokens_max,
            "price_known": self.price_known,
            "usd_per_mtok_input": self.usd_per_mtok_input,
            "usd_per_mtok_output": self.usd_per_mtok_output,
            "estimated_usd": self.estimated_usd,
            "price_vintage": self.price_vintage,
            "basis": (
                "Input tokens estimated from the prompt length (about 4 characters per token); "
                "output counted at the output-token cap, so the figure is an upper bound."
            ),
        }


def price_for(provider: str, model: str) -> tuple[float, float] | None:
    return PRICES_USD_PER_MTOK.get((str(provider or "").lower(), str(model or "").strip()))


def estimate_tokens(text: str) -> int:
    """Rough input-token count for a prompt, at a fixed characters-per-token rate."""
    return int(math.ceil(len(text or "") / CHARS_PER_TOKEN))


def estimate_cost(
    provider: str,
    model: str,
    *,
    input_text: str,
    output_tokens_max: int,
) -> CostEstimate:
    """Token and dollar estimate for one request. The dollar figure is None when the price is unknown."""
    tokens_in = estimate_tokens(input_text)
    tokens_out = max(0, int(output_tokens_max))
    price = price_for(provider, model)
    if price is None:
        return CostEstimate(
            provider=provider, model=model, input_tokens_est=tokens_in, output_tokens_max=tokens_out,
            price_known=False, usd_per_mtok_input=None, usd_per_mtok_output=None,
            estimated_usd=None, price_vintage=None,
        )
    p_in, p_out = price
    usd = (tokens_in * p_in + tokens_out * p_out) / 1_000_000.0
    return CostEstimate(
        provider=provider, model=model, input_tokens_est=tokens_in, output_tokens_max=tokens_out,
        price_known=True, usd_per_mtok_input=p_in, usd_per_mtok_output=p_out,
        estimated_usd=round(usd, 6), price_vintage=PRICE_VINTAGE,
    )


__all__ = [
    "CHARS_PER_TOKEN",
    "PRICES_USD_PER_MTOK",
    "PRICE_VINTAGE",
    "CostEstimate",
    "estimate_cost",
    "estimate_tokens",
    "price_for",
]
