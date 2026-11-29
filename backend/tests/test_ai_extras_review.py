"""Review fixes for the AI extras: checklist heuristics and advice wording. Offline; no network."""
from __future__ import annotations

from showme.assistant import guardrails, prompt_optimizer


def _ok(items, item_id: str) -> bool:
    return next(i.ok for i in items if i.id == item_id)


def test_last_price_is_not_a_time_range():
    items = prompt_optimizer.checklist("What is the last price of AAPL?")
    assert _ok(items, "time_range") is False


def test_past_performance_is_not_a_time_range():
    items = prompt_optimizer.checklist("Show past performance for MSFT")
    assert _ok(items, "time_range") is False


def test_real_time_ranges_still_count():
    for draft in (
        "Compare AAPL over the last 1y in a table",
        "Show NVDA revenue for the last 3 quarters",
        "What drove MSFT in past 2 years",
        "Plot AAPL since 2024",
    ):
        assert _ok(prompt_optimizer.checklist(draft), "time_range") is True, draft


def test_uppercase_question_words_are_not_symbols():
    items = prompt_optimizer.checklist("WHAT IS NEW IN THE TOP LIST")
    assert _ok(items, "symbol") is False


def test_real_symbols_still_count():
    assert _ok(prompt_optimizer.checklist("compare AAPL and $MSFT"), "symbol") is True


def test_where_to_put_savings_is_advice():
    decision = guardrails.compliance_decision("Where should I put my savings this year?")
    assert decision.advice_request is True
    assert decision.message


def test_plain_factual_question_is_not_advice():
    assert guardrails.compliance_decision("What was Apple's revenue in 2024?").advice_request is False
