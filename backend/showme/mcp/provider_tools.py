"""Convert normalised MCP tools into the tool formats of LLM providers.

Input is the shape ``showme.mcp.client.normalize_tool`` produces:
``{"name", "description", "input_schema", "annotations"}``.

* ``to_anthropic`` -> ``{"name", "description", "input_schema"}`` (Messages API tools).
* ``to_openai``    -> ``{"type": "function", "function": {"name", "description", "parameters"}}``.

Names are sanitised to ``[a-zA-Z0-9_-]{1,64}`` (both providers reject other
characters); a name that sanitises to nothing becomes ``tool``. Schemas that
are not a JSON object schema fall back to an empty object schema, so a
provider never receives a schema it would refuse. Nothing here calls a model.
"""
from __future__ import annotations

import re
from typing import Any, Iterable

MAX_NAME_CHARS = 64
MAX_DESCRIPTION_CHARS = 1024
PROVIDERS = ("anthropic", "openai")

_INVALID = re.compile(r"[^a-zA-Z0-9_-]+")


def sanitize_name(name: Any) -> str:
    """A provider-safe tool name: ``[a-zA-Z0-9_-]``, at most 64 characters."""
    cleaned = _INVALID.sub("_", str(name or "")).strip("_")[:MAX_NAME_CHARS]
    return cleaned or "tool"


def empty_object_schema() -> dict[str, Any]:
    return {"type": "object", "properties": {}}


def object_schema(schema: Any) -> dict[str, Any]:
    """The schema as given when it is a JSON object schema, else an empty object schema."""
    if isinstance(schema, dict) and schema.get("type") == "object":
        return schema
    return empty_object_schema()


def _description(value: Any) -> str:
    return str(value or "")[:MAX_DESCRIPTION_CHARS]


def to_anthropic(tool: dict[str, Any]) -> dict[str, Any]:
    return {
        "name": sanitize_name(tool.get("name")),
        "description": _description(tool.get("description")),
        "input_schema": object_schema(tool.get("input_schema")),
    }


def to_openai(tool: dict[str, Any]) -> dict[str, Any]:
    return {
        "type": "function",
        "function": {
            "name": sanitize_name(tool.get("name")),
            "description": _description(tool.get("description")),
            "parameters": object_schema(tool.get("input_schema")),
        },
    }


def convert_tools(tools: Iterable[dict[str, Any]], provider: str) -> list[dict[str, Any]]:
    """Convert many tools for one provider. Sanitised names are made unique
    (``name``, ``name_2``, ...) so two tools never collapse into one."""
    if provider not in PROVIDERS:
        raise ValueError(f"provider must be one of: {', '.join(PROVIDERS)}")
    convert = to_anthropic if provider == "anthropic" else to_openai
    out: list[dict[str, Any]] = []
    taken: set[str] = set()
    for tool in tools:
        if not isinstance(tool, dict):
            continue
        converted = convert(tool)
        name = _name_of(converted, provider)
        base, n = name, 2
        while name in taken:
            suffix = f"_{n}"
            name = base[: MAX_NAME_CHARS - len(suffix)] + suffix
            n += 1
        taken.add(name)
        _set_name(converted, provider, name)
        out.append(converted)
    return out


def _name_of(converted: dict[str, Any], provider: str) -> str:
    return converted["name"] if provider == "anthropic" else converted["function"]["name"]


def _set_name(converted: dict[str, Any], provider: str, name: str) -> None:
    if provider == "anthropic":
        converted["name"] = name
    else:
        converted["function"]["name"] = name


__all__ = [
    "PROVIDERS",
    "convert_tools",
    "empty_object_schema",
    "object_schema",
    "sanitize_name",
    "to_anthropic",
    "to_openai",
]
