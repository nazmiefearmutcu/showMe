"""GEO must be reachable through the function registry, not only importable.

Found in live QA: the class lacked @FunctionRegistry.register, so /api/fn/GEO
answered "unknown function" although every unit test (which instantiated the
class directly) passed.
"""

from showme.engine.core.base_function import FunctionRegistry


def test_geo_is_registered():
    import showme.engine.functions.news.geo  # noqa: F401

    assert FunctionRegistry.get("GEO") is not None
    assert "GEO" in FunctionRegistry.codes()
