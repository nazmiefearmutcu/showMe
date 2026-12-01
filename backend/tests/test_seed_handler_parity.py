"""Every manifest seed has a registered engine handler (except server-native codes).

A seed without a handler is a function the catalogue describes but
/api/fn/<code> answers "unknown function" for — invisible to unit tests that
instantiate the handler class directly (the GEO defect found in live QA).
"""

import importlib
import pkgutil

import showme.engine.functions as functions_pkg
from showme.engine.core.base_function import FunctionRegistry
from showme.manifest.registry import REGISTRY
from showme.manifest.seeds import load_seeds

# Implemented inside the server itself rather than as engine classes.
SERVER_NATIVE = {"GP", "HP", "QUOTE", "WATCH"}


def test_every_seed_has_a_registered_handler():
    load_seeds()
    for mod in pkgutil.walk_packages(functions_pkg.__path__, functions_pkg.__name__ + "."):
        importlib.import_module(mod.name)
    missing = set(REGISTRY.codes()) - set(FunctionRegistry.codes()) - SERVER_NATIVE
    assert not missing, f"manifest seeds without a registered handler: {sorted(missing)}"
