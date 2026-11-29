"""Crypto parity package 2: every new or extended function is reachable through the registry.

Found in live QA of wave 1: a class without @FunctionRegistry.register answered
"unknown function" although its unit tests (which instantiate the class) passed.
"""

from __future__ import annotations

from showme.engine.core.base_function import FunctionRegistry


def _load() -> None:
    import showme.engine.functions.misc.poly  # noqa: F401
    import showme.engine.functions.misc.poly_detail  # noqa: F401
    import showme.engine.functions.misc.suph  # noqa: F401
    import showme.engine.functions.misc.swq  # noqa: F401
    import showme.engine.functions.misc.wlt  # noqa: F401


def test_new_functions_are_registered() -> None:
    _load()
    for code in ("SUPH", "WLT", "SWQ", "POLY", "POLYD"):
        assert FunctionRegistry.get(code) is not None, f"{code} is not registered"
        assert code in FunctionRegistry.codes()


def test_new_function_classes_carry_a_description() -> None:
    _load()
    for code in ("SUPH", "WLT", "SWQ"):
        cls = FunctionRegistry.get(code)
        assert isinstance(getattr(cls, "description", None), str) and cls.description.strip(), code


def test_each_new_seed_has_a_registered_handler_and_a_manifest() -> None:
    from showme.manifest.registry import REGISTRY
    from showme.manifest.seeds import load_seeds

    _load()
    load_seeds()
    for code in ("SUPH", "WLT", "SWQ"):
        assert FunctionRegistry.get(code) is not None
        assert code in REGISTRY, f"{code} has no seed manifest"
        assert REGISTRY.get(code).code == code
