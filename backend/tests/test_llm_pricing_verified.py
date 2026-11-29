"""Price table checks for the Anthropic rows verified against the live pricing page (2026-11-30)."""

from showme.engine.services import llm_pricing


def test_verified_anthropic_rates_present():
    assert llm_pricing.price_for("anthropic", "claude-sonnet-4-6") == (3.00, 15.00)
    assert llm_pricing.price_for("anthropic", "claude-opus-5") == (5.00, 25.00)
    assert llm_pricing.price_for("anthropic", "claude-haiku-5-5") == (0.10, 0.50)


def test_vintage_states_verification_status():
    assert "2026-11-30" in llm_pricing.PRICE_VINTAGE
    assert "unverified" in llm_pricing.PRICE_VINTAGE


def test_haiku_55_above_ceiling_has_no_dollar_figure():
    est = llm_pricing.estimate_cost("anthropic", "claude-haiku-5-5", input_text="x" * 500_000, output_tokens_max=100)
    assert est.price_known is False
    assert est.estimated_usd is None


def test_haiku_55_below_ceiling_priced():
    est = llm_pricing.estimate_cost("anthropic", "claude-haiku-5-5", input_text="x" * 4000, output_tokens_max=1000)
    assert est.price_known is True
    assert est.estimated_usd == round((1000 * 0.10 + 1000 * 0.50) / 1_000_000, 6)
