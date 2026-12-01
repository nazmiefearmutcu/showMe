"""Argument validation against MCP tool inputSchema (offline)."""
from __future__ import annotations

from showme.mcp.schema import validate_arguments


SCHEMA = {
    "type": "object",
    "properties": {
        "symbol": {"type": "string", "minLength": 1, "maxLength": 8, "pattern": "^[A-Z]+$"},
        "qty": {"type": "integer", "minimum": 1, "maximum": 100},
        "side": {"enum": ["buy", "sell"]},
        "tags": {"type": "array", "items": {"type": "string"}, "maxItems": 3},
    },
    "required": ["symbol", "qty"],
    "additionalProperties": False,
}


def test_valid_arguments_pass():
    assert validate_arguments(SCHEMA, {"symbol": "AAPL", "qty": 10, "side": "buy", "tags": ["a"]}) == []


def test_missing_required_is_reported():
    errors = validate_arguments(SCHEMA, {"symbol": "AAPL"})
    assert any("qty" in e and "required" in e for e in errors)


def test_wrong_type_is_reported():
    errors = validate_arguments(SCHEMA, {"symbol": "AAPL", "qty": "10"})
    assert any(e.startswith("$.qty") and "integer" in e for e in errors)


def test_integer_rejects_bool_and_accepts_integral_float():
    assert validate_arguments(SCHEMA, {"symbol": "A", "qty": True})
    assert validate_arguments(SCHEMA, {"symbol": "A", "qty": 5.0}) == []
    assert validate_arguments(SCHEMA, {"symbol": "A", "qty": 5.5})


def test_bounds_pattern_and_enum():
    assert validate_arguments(SCHEMA, {"symbol": "aapl", "qty": 1})  # pattern
    assert validate_arguments(SCHEMA, {"symbol": "", "qty": 1})  # minLength
    assert validate_arguments(SCHEMA, {"symbol": "ABCDEFGHI", "qty": 1})  # maxLength
    assert validate_arguments(SCHEMA, {"symbol": "A", "qty": 0})  # minimum
    assert validate_arguments(SCHEMA, {"symbol": "A", "qty": 101})  # maximum
    assert validate_arguments(SCHEMA, {"symbol": "A", "qty": 1, "side": "hold"})  # enum


def test_array_items_and_max_items():
    errors = validate_arguments(SCHEMA, {"symbol": "A", "qty": 1, "tags": ["a", 2, "c", "d"]})
    assert any("items" not in e and "[1]" in e for e in errors)
    assert any("at most 3" in e for e in errors)


def test_additional_properties_false_rejects_unknown_keys():
    errors = validate_arguments(SCHEMA, {"symbol": "A", "qty": 1, "extra": 1})
    assert any("unexpected property" in e for e in errors)


def test_additional_properties_schema_applies_to_extras():
    schema = {"type": "object", "properties": {}, "additionalProperties": {"type": "number"}}
    assert validate_arguments(schema, {"x": 1}) == []
    assert validate_arguments(schema, {"x": "no"})


def test_ref_any_of_one_of_all_of():
    schema = {
        "$defs": {"num": {"type": "number"}},
        "type": "object",
        "properties": {
            "a": {"$ref": "#/$defs/num"},
            "b": {"anyOf": [{"type": "string"}, {"type": "integer"}]},
            "c": {"oneOf": [{"type": "string"}, {"type": "integer"}]},
            "d": {"allOf": [{"type": "string"}, {"minLength": 2}]},
        },
    }
    assert validate_arguments(schema, {"a": 1.5, "b": "x", "c": 3, "d": "ok"}) == []
    assert validate_arguments(schema, {"a": "no"})
    assert validate_arguments(schema, {"b": [1]})
    assert validate_arguments(schema, {"c": True})  # matches neither branch
    assert validate_arguments(schema, {"d": "x"})


def test_missing_schema_accepts_any_object():
    assert validate_arguments(None, {"anything": 1}) == []
    assert validate_arguments({}, {}) == []


def test_null_type_and_unknown_keywords_are_ignored():
    schema = {"type": "object", "properties": {"x": {"type": ["string", "null"], "x-custom": 5}}}
    assert validate_arguments(schema, {"x": None}) == []
    assert validate_arguments(schema, {"x": 3})


def test_unresolvable_ref_does_not_reject():
    assert validate_arguments({"properties": {"a": {"$ref": "#/nope"}}}, {"a": 1}) == []
