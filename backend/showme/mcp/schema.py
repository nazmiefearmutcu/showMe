"""JSON Schema subset validator for MCP tool arguments.

Covers the keywords MCP servers actually use in ``inputSchema``: ``type``,
``enum``, ``const``, ``required``, ``properties``, ``additionalProperties``,
``items`` (single or tuple form), length and count bounds, ``pattern``,
numeric bounds, ``anyOf``/``oneOf``/``allOf`` and local ``$ref`` into
``$defs``/``definitions``. Unknown keywords are ignored, which matches the
JSON Schema rule that annotations never reject an instance.

``validate_arguments`` returns a list of human readable error strings; an
empty list means the arguments may be sent to the server.
"""
from __future__ import annotations

import re
from typing import Any, Callable

_MAX_DEPTH = 32


def _is_int(value: Any) -> bool:
    if isinstance(value, bool):
        return False
    if isinstance(value, int):
        return True
    return isinstance(value, float) and value.is_integer()


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


_TYPE_CHECKS: dict[str, Callable[[Any], bool]] = {
    "string": lambda v: isinstance(v, str),
    "boolean": lambda v: isinstance(v, bool),
    "integer": _is_int,
    "number": _is_number,
    "array": lambda v: isinstance(v, list),
    "object": lambda v: isinstance(v, dict),
    "null": lambda v: v is None,
}


def _type_name(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, int):
        return "integer"
    if isinstance(value, float):
        return "number"
    if isinstance(value, str):
        return "string"
    if isinstance(value, list):
        return "array"
    if isinstance(value, dict):
        return "object"
    return type(value).__name__


def _resolve_ref(root: dict[str, Any], ref: str) -> dict[str, Any] | None:
    if not ref.startswith("#/"):
        return None
    node: Any = root
    for part in ref[2:].split("/"):
        part = part.replace("~1", "/").replace("~0", "~")
        if not isinstance(node, dict) or part not in node:
            return None
        node = node[part]
    return node if isinstance(node, dict) else None


def _check(
    schema: Any,
    value: Any,
    path: str,
    errors: list[str],
    root: dict[str, Any],
    depth: int,
) -> None:
    if not isinstance(schema, dict):
        return  # boolean / missing schemas accept everything
    if depth > _MAX_DEPTH:
        errors.append(f"{path}: schema nesting too deep")
        return

    if "$ref" in schema:
        target = _resolve_ref(root, str(schema["$ref"]))
        if target is not None:
            _check(target, value, path, errors, root, depth + 1)
        return

    declared = schema.get("type")
    if declared is not None:
        names = [declared] if isinstance(declared, str) else [t for t in declared if isinstance(t, str)]
        if names and not any(_TYPE_CHECKS.get(t, lambda _v: True)(value) for t in names):
            errors.append(f"{path}: expected {' or '.join(names)}, got {_type_name(value)}")
            return

    if "const" in schema and value != schema["const"]:
        errors.append(f"{path}: must equal {schema['const']!r}")
    if "enum" in schema and isinstance(schema["enum"], list) and value not in schema["enum"]:
        errors.append(f"{path}: must be one of {schema['enum']!r}")

    if isinstance(value, str):
        min_len = schema.get("minLength")
        max_len = schema.get("maxLength")
        if isinstance(min_len, int) and len(value) < min_len:
            errors.append(f"{path}: shorter than {min_len} characters")
        if isinstance(max_len, int) and len(value) > max_len:
            errors.append(f"{path}: longer than {max_len} characters")
        pattern = schema.get("pattern")
        if isinstance(pattern, str):
            try:
                if re.search(pattern, value) is None:
                    errors.append(f"{path}: does not match pattern {pattern!r}")
            except re.error:
                pass  # servers may use ECMA-only syntax; do not reject on it

    if _is_number(value):
        minimum = schema.get("minimum")
        maximum = schema.get("maximum")
        ex_min = schema.get("exclusiveMinimum")
        ex_max = schema.get("exclusiveMaximum")
        if _is_number(minimum) and value < minimum:
            errors.append(f"{path}: must be >= {minimum}")
        if _is_number(maximum) and value > maximum:
            errors.append(f"{path}: must be <= {maximum}")
        if _is_number(ex_min) and value <= ex_min:
            errors.append(f"{path}: must be > {ex_min}")
        if _is_number(ex_max) and value >= ex_max:
            errors.append(f"{path}: must be < {ex_max}")

    if isinstance(value, list):
        min_items = schema.get("minItems")
        max_items = schema.get("maxItems")
        if isinstance(min_items, int) and len(value) < min_items:
            errors.append(f"{path}: needs at least {min_items} items")
        if isinstance(max_items, int) and len(value) > max_items:
            errors.append(f"{path}: allows at most {max_items} items")
        items = schema.get("items")
        if isinstance(items, dict):
            for idx, item in enumerate(value):
                _check(items, item, f"{path}[{idx}]", errors, root, depth + 1)
        elif isinstance(items, list):
            for idx, (sub, item) in enumerate(zip(items, value)):
                _check(sub, item, f"{path}[{idx}]", errors, root, depth + 1)

    if isinstance(value, dict):
        required = schema.get("required")
        if isinstance(required, list):
            for key in required:
                if isinstance(key, str) and key not in value:
                    errors.append(f"{path}.{key}: required")
        props = schema.get("properties")
        props = props if isinstance(props, dict) else {}
        for key, sub in props.items():
            if key in value:
                _check(sub, value[key], f"{path}.{key}", errors, root, depth + 1)
        additional = schema.get("additionalProperties", True)
        extra = [k for k in value if k not in props]
        if additional is False:
            for key in extra:
                errors.append(f"{path}.{key}: unexpected property")
        elif isinstance(additional, dict):
            for key in extra:
                _check(additional, value[key], f"{path}.{key}", errors, root, depth + 1)

    all_of = schema.get("allOf")
    if isinstance(all_of, list):
        for sub in all_of:
            _check(sub, value, path, errors, root, depth + 1)

    any_of = schema.get("anyOf")
    if isinstance(any_of, list) and any_of:
        if not any(_errors_for(sub, value, path, root, depth + 1) == [] for sub in any_of):
            errors.append(f"{path}: matches none of the allowed shapes")

    one_of = schema.get("oneOf")
    if isinstance(one_of, list) and one_of:
        matches = sum(1 for sub in one_of if _errors_for(sub, value, path, root, depth + 1) == [])
        if matches != 1:
            errors.append(f"{path}: must match exactly one allowed shape (matched {matches})")


def _errors_for(schema: Any, value: Any, path: str, root: dict[str, Any], depth: int) -> list[str]:
    sub_errors: list[str] = []
    _check(schema, value, path, sub_errors, root, depth)
    return sub_errors


def validate_arguments(schema: Any, arguments: Any) -> list[str]:
    """Return validation errors for ``arguments`` against a tool ``inputSchema``.

    A missing or non-object schema accepts any object, mirroring how MCP
    clients treat tools that declare no parameters.
    """
    if not isinstance(schema, dict):
        schema = {"type": "object"}
    if arguments is None:
        arguments = {}
    errors: list[str] = []
    _check(schema, arguments, "$", errors, schema, 0)
    return errors


__all__ = ["validate_arguments"]
