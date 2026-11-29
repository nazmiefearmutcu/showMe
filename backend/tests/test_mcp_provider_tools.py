"""Provider tool formats for MCP tools (pure conversion, no network, no model)."""
from __future__ import annotations

import pytest

from showme.mcp.client import normalize_tool
from showme.mcp.provider_tools import (
    convert_tools,
    sanitize_name,
    to_anthropic,
    to_openai,
)

SCHEMA = {
    "type": "object",
    "properties": {"symbol": {"type": "string"}},
    "required": ["symbol"],
}


def test_anthropic_shape_keeps_name_description_and_schema():
    out = to_anthropic({"name": "get_quote", "description": "Quote", "input_schema": SCHEMA})
    assert out == {"name": "get_quote", "description": "Quote", "input_schema": SCHEMA}


def test_openai_shape_wraps_in_function_envelope():
    out = to_openai({"name": "get_quote", "description": "Quote", "input_schema": SCHEMA})
    assert out == {
        "type": "function",
        "function": {"name": "get_quote", "description": "Quote", "parameters": SCHEMA},
    }


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("mcp.server/tool name", "mcp_server_tool_name"),
        ("ok-name_1", "ok-name_1"),
        ("  ", "tool"),
        ("", "tool"),
        ("!!!", "tool"),
        ("a" * 80, "a" * 64),
    ],
)
def test_sanitize_name_is_provider_safe(raw, expected):
    name = sanitize_name(raw)
    assert name == expected
    assert 1 <= len(name) <= 64
    assert all(ch.isascii() and (ch.isalnum() or ch in "_-") for ch in name)


def test_non_object_or_missing_schema_falls_back_to_empty_object():
    for schema in (None, "string", {"type": "array"}, [], {}):
        out = to_anthropic({"name": "t", "input_schema": schema})
        assert out["input_schema"] == {"type": "object", "properties": {}}
        assert to_openai({"name": "t", "input_schema": schema})["function"]["parameters"] == {
            "type": "object",
            "properties": {},
        }


def test_missing_description_becomes_empty_string_and_long_one_is_capped():
    assert to_anthropic({"name": "t"})["description"] == ""
    assert len(to_openai({"name": "t", "description": "d" * 5000})["function"]["description"]) == 1024


def test_normalised_tool_from_client_converts_for_both_providers():
    raw = normalize_tool({"name": "echo", "description": "Echo", "inputSchema": SCHEMA})
    assert raw is not None
    assert to_anthropic(raw)["input_schema"] == SCHEMA
    assert to_openai(raw)["function"]["parameters"] == SCHEMA


def test_convert_tools_dedupes_colliding_sanitised_names():
    tools = [
        {"name": "a b", "input_schema": SCHEMA},
        {"name": "a_b", "input_schema": SCHEMA},
        {"name": "a.b"},
    ]
    names = [t["name"] for t in convert_tools(tools, "anthropic")]
    assert names == ["a_b", "a_b_2", "a_b_3"]
    names_openai = [t["function"]["name"] for t in convert_tools(tools, "openai")]
    assert names_openai == names


def test_convert_tools_rejects_unknown_provider_and_skips_junk():
    with pytest.raises(ValueError):
        convert_tools([], "gemini")
    out = convert_tools([None, "x", {"name": "ok"}], "openai")  # type: ignore[list-item]
    assert [t["function"]["name"] for t in out] == ["ok"]
