"""Destructive-tool gate and tool catalog for the ASK assistant (no network)."""
from __future__ import annotations

from types import SimpleNamespace

from showme.assistant.ask_policy import DENIED_CODES, decide, is_llm_callable
from showme.assistant.tool_loop import MAX_TOOLS, build_tools


def test_order_and_execution_codes_are_denied_in_every_category():
    for code in ("EMSX", "AIM", "TSOX", "FXGO", "BBGT", "EXEC", "ACCT", "LOTS"):
        assert code in DENIED_CODES
        assert not is_llm_callable(code, "trade")
        # The explicit deny list holds even if a code is filed under a read-only category.
        assert not is_llm_callable(code, "equity")


def test_trade_category_is_never_callable():
    assert not is_llm_callable("TCA", "trade")
    assert not is_llm_callable("SOMETHING", "trade")


def test_misc_and_comm_and_api_categories_are_denied_by_default():
    assert not is_llm_callable("ALRT", "misc")
    assert not is_llm_callable("MSG", "comm")
    assert not is_llm_callable("DAPI", "api")
    assert not is_llm_callable("CASE", "litigation")


def test_read_only_market_categories_are_allowed():
    assert is_llm_callable("DES", "equity")
    assert is_llm_callable("FXRATE", "fx")
    assert is_llm_callable("ECO", "macro")
    assert is_llm_callable("TOP", "news")
    assert is_llm_callable("WIRP", "bond")
    assert is_llm_callable("OMON", "derivative")


def test_portfolio_denied_except_reviewed_read_only_views():
    assert is_llm_callable("PORT", "portfolio")
    assert is_llm_callable("PNAV", "portfolio")
    decision = decide("PORT_OPT", "portfolio")
    assert decision.allowed is False
    assert "allow list" in decision.reason


def test_unknown_or_empty_category_is_denied():
    assert not is_llm_callable("FOO", None)
    assert not is_llm_callable("FOO", "")
    assert not decide("", "equity").allowed


def test_decision_normalises_code_case():
    assert decide("des", "equity").code == "DES"
    assert decide("exec", "trade").allowed is False


def _entry(code: str, category: str, description: str = "d") -> SimpleNamespace:
    return SimpleNamespace(code=code, category=category, description=description, name=code)


def test_build_tools_offers_only_callable_codes():
    entries = [
        _entry("DES", "equity"),
        _entry("EXEC", "trade"),
        _entry("EMSX", "equity"),
        _entry("ECO", "macro"),
        _entry("ALRT", "misc"),
    ]
    tools, name_to_code = build_tools(entries)
    names = sorted(t["name"] for t in tools)
    assert names == ["des", "eco"]
    assert name_to_code == {"des": "DES", "eco": "ECO"}
    for tool in tools:
        assert tool["input_schema"]["type"] == "object"
        assert tool["description"].startswith(name_to_code[tool["name"]] + ":")


def test_build_tools_uses_manifest_inputs_when_present():
    spec_symbol = SimpleNamespace(name="symbol", description="Ticker", required=True,
                                  control=SimpleNamespace(value="symbol_picker"))
    spec_limit = SimpleNamespace(name="limit", description="Rows", required=False,
                                 control=SimpleNamespace(value="number"))
    manifest = SimpleNamespace(inputs=[spec_symbol, spec_limit])
    tools, _ = build_tools([_entry("DES", "equity")], {"DES": manifest})
    schema = tools[0]["input_schema"]
    assert schema["properties"]["symbol"]["type"] == "string"
    assert schema["properties"]["limit"]["type"] == "number"
    assert schema["required"] == ["symbol"]


def test_build_tools_caps_the_catalog_size():
    entries = [_entry(f"F{i:03d}", "equity") for i in range(MAX_TOOLS + 20)]
    tools, _ = build_tools(entries)
    assert len(tools) == MAX_TOOLS
