"""Every function that answers ok offline must declare its data_mode (modesweep).

With every outbound connection refused, a function that still answers ``ok``
has computed the answer from the caller's inputs, a local store or a reference
table. Its result must say so with ``metadata.data_mode``; otherwise the pane
chrome falls back to source-name guessing and can paint a LIVE pill on it.

Three gates:

* static - every handler's declared ``DATA_MODE`` is a sanctioned, non-live mode;
* unit - the stamping rules in ``showme.engine.core.data_mode`` and the timeout
  fallback envelope declare the honest failure mode;
* offline sweep - ``scripts/data_mode_sweep.py`` runs in a subprocess (fresh
  singletons, throw-away SHOWME_HOME, network cut) and no ok response may lack a
  ``data_mode`` unless it is listed in :data:`ALLOWLIST` with a reason.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import pytest

BACKEND = Path(__file__).resolve().parents[1]
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

from showme.engine.core import data_mode as dm  # noqa: E402
from showme.engine.core.base_function import FunctionRegistry, FunctionResult  # noqa: E402
from tests.test_data_mode_vocabulary import SANCTIONED_DATA_MODES  # noqa: E402

#: Ok-offline functions that may stay without a declared mode, each with the
#: reason. Keep this list short; every entry is a finding to close.
ALLOWLIST: dict[str, str] = {
    "DAPI": (
        "api/dapi.py is owned by the orchestrator (central integration): the REST "
        "spec answers ok from static reference text and should declare "
        "DATA_MODE = 'reference'."
    ),
}


def _registered_classes() -> list[type]:
    from showme.audit import gate

    gate.registry_sources()  # imports every handler module
    return list(FunctionRegistry.list_all())


@pytest.mark.parametrize("cls", _registered_classes(), ids=lambda c: c.__name__)
def test_declared_class_mode_is_sanctioned_and_not_live(cls: type) -> None:
    mode = getattr(cls, "DATA_MODE", None)
    if mode is None:
        return
    assert mode in SANCTIONED_DATA_MODES, f"{cls.__name__}.DATA_MODE={mode!r} is not sanctioned"
    assert not mode.startswith("live"), f"{cls.__name__} declares a live mode by default"


def _result(data: object, metadata: dict | None = None) -> FunctionResult:
    return FunctionResult(code="TST", instrument=None, data=data, metadata=metadata or {})


@pytest.mark.parametrize(
    ("status", "expected"),
    [
        ("provider_unavailable", "provider_unavailable"),
        ("not_configured", "not_configured"),
        ("empty", "empty"),
        ("empty_ledger", "empty"),
        ("input_error", "unavailable"),
        ("calc_error", "unavailable"),
        ("needs_input", "unavailable"),
        ("ok", None),
    ],
)
def test_failure_status_maps_to_honest_mode(status: str, expected: str | None) -> None:
    assert dm.failure_mode_for(status) == expected


def test_declared_default_stamped_on_ok_result_only() -> None:
    ok = dm.apply_data_mode(_result({"status": "ok"}), "modeled")
    assert ok.metadata["data_mode"] == "modeled"
    assert ok.metadata["live"] is False


def test_failure_overrides_declared_default() -> None:
    res = dm.apply_data_mode(_result({"status": "input_error"}), "modeled")
    assert res.metadata["data_mode"] == "unavailable"


def test_handler_mode_is_never_overwritten() -> None:
    res = dm.apply_data_mode(_result({"status": "provider_unavailable"}, {"data_mode": "live_official"}), None)
    assert res.metadata["data_mode"] == "live_official"


def test_live_feed_without_declared_default_is_left_to_the_server() -> None:
    res = dm.apply_data_mode(_result({"status": "ok"}), None)
    assert "data_mode" not in res.metadata


def test_timeout_fallback_envelope_declares_provider_unavailable() -> None:
    from showme import server

    payload = server.fallback_function_payload("TSTX", {}, "function timed out after 8s", "TimeoutError")
    assert payload["metadata"]["data_mode"] == "provider_unavailable"
    assert payload["metadata"]["live"] is False


def test_offline_ok_responses_declare_data_mode() -> None:
    out = Path(tempfile.mkdtemp(prefix="dm-sweep-")) / "sweep.json"
    env = dict(os.environ)
    env.pop("SHOWME_HOME", None)
    proc = subprocess.run(
        [sys.executable, str(BACKEND / "scripts" / "data_mode_sweep.py"), "--json", str(out)],
        cwd=str(BACKEND),
        capture_output=True,
        text=True,
        timeout=1500,
        env=env,
    )
    assert proc.returncode == 0, proc.stderr[-2000:]
    report = json.loads(out.read_text(encoding="utf-8"))
    offenders = sorted(
        code for code, rec in report["functions"].items()
        if rec.get("status") == "ok" and rec.get("data_mode") is None and code not in ALLOWLIST
    )
    assert not offenders, f"ok offline without data_mode (declare DATA_MODE or stamp it): {offenders}"
    stale = sorted(code for code in ALLOWLIST if code in report["functions"]
                   and report["functions"][code].get("data_mode") is not None)
    assert not stale, f"allowlist entries that now declare a mode (remove them): {stale}"


@pytest.mark.parametrize("status", ["reference", "computed", "found", "stale", "warming", "ready", "saved"])
def test_non_failure_statuses_are_not_stamped_as_failures(status: str) -> None:
    # Review fix (modesweep): "reference" was once read as a failure and stamped
    # UNAVAILABLE on valid reference screens. Success-like statuses must pass through.
    assert dm.failure_mode_for(status) is None
    res = dm.apply_data_mode(_result({"status": status}), None)
    assert "data_mode" not in res.metadata


def test_reference_screen_status_keeps_no_failure_mode_with_declared_default() -> None:
    res = dm.apply_data_mode(_result({"status": "reference"}), "reference")
    assert res.metadata["data_mode"] == "reference"
    assert res.metadata["live"] is False


def test_stamped_mode_forces_live_false_even_if_handler_set_live_true() -> None:
    # Review fix: setdefault("live", False) left a handler's live=True in place
    # next to a stamped failure mode.
    res = dm.apply_data_mode(_result({"status": "input_error"}, {"live": True}), "modeled")
    assert res.metadata["data_mode"] == "unavailable"
    assert res.metadata["live"] is False


def test_modeled_default_is_partial_live_when_a_live_feed_was_consumed() -> None:
    # Review fix: DCFS (yfinance dividend) and GREEKS (yfinance history, FRED rate)
    # were labelled MODELED with no trace of the live inputs.
    result = _result({"status": "ok"})
    result.sources = ["black_scholes_model", "yfinance", "fred"]
    res = dm.apply_data_mode(result, "modeled")
    assert res.metadata["data_mode"] == "partial_live"
    assert res.metadata["live"] is False


def test_modeled_default_stays_modeled_without_live_inputs() -> None:
    result = _result({"status": "ok"})
    result.sources = ["black_scholes_model"]
    assert dm.apply_data_mode(result, "modeled").metadata["data_mode"] == "modeled"


def test_timeout_fallback_for_a_calculator_is_unavailable_not_provider_down() -> None:
    # Review fix: a timed-out DCFS/ALRT/CDE is not a provider outage.
    from showme import server

    payload = server.fallback_function_payload("DCFS", {}, "function timed out after 8s", "TimeoutError")
    assert payload["metadata"]["data_mode"] == "unavailable"
    assert payload["metadata"]["live"] is False
