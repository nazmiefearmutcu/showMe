"""Health-probe routes: /api/health, /api/sidecar/info, /api/sidecar/ticker.

The X-Sentiment ``/api/x/health`` lives in ``xai.py`` because it shares the
RoBERTa singleton lifecycle with the other X routes.
"""
from __future__ import annotations

import logging
import sys
from datetime import datetime, timezone
from typing import Any

from fastapi import APIRouter, FastAPI

from . import AppDeps

LOG = logging.getLogger("showme.server.health")

_MIB = 1024 * 1024


def _windows_working_set_bytes() -> int:
    """Current working set of this process via psapi (stdlib ctypes only)."""
    import ctypes
    from ctypes import wintypes

    class PROCESS_MEMORY_COUNTERS(ctypes.Structure):  # noqa: N801 - Win32 name
        _fields_ = [
            ("cb", wintypes.DWORD),
            ("PageFaultCount", wintypes.DWORD),
            ("PeakWorkingSetSize", ctypes.c_size_t),
            ("WorkingSetSize", ctypes.c_size_t),
            ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
            ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
            ("PagefileUsage", ctypes.c_size_t),
            ("PeakPagefileUsage", ctypes.c_size_t),
        ]

    psapi = ctypes.WinDLL("psapi", use_last_error=True)
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.GetCurrentProcess.restype = wintypes.HANDLE
    psapi.GetProcessMemoryInfo.argtypes = [
        wintypes.HANDLE,
        ctypes.POINTER(PROCESS_MEMORY_COUNTERS),
        wintypes.DWORD,
    ]
    psapi.GetProcessMemoryInfo.restype = wintypes.BOOL
    counters = PROCESS_MEMORY_COUNTERS()
    counters.cb = ctypes.sizeof(PROCESS_MEMORY_COUNTERS)
    if not psapi.GetProcessMemoryInfo(kernel32.GetCurrentProcess(), ctypes.byref(counters), counters.cb):
        raise OSError(ctypes.get_last_error(), "GetProcessMemoryInfo failed")
    return int(counters.WorkingSetSize)


def _posix_memory_bytes() -> tuple[int, str]:
    """Resident memory on POSIX: current RSS from /proc when present, else peak RSS from getrusage."""
    import os

    statm = "/proc/self/statm"
    if os.path.exists(statm):
        with open(statm, encoding="ascii") as handle:
            resident_pages = int(handle.read().split()[1])
        return resident_pages * os.sysconf("SC_PAGE_SIZE"), "rss"
    import resource

    peak = int(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
    # ru_maxrss is bytes on macOS and kilobytes elsewhere.
    return (peak if sys.platform == "darwin" else peak * 1024), "peak_rss"


def process_memory(platform: str | None = None) -> dict[str, Any]:
    """Sidecar process memory for the status clock.

    Returns ``memory_mb`` (float) with ``memory_kind`` naming what was measured
    (``working_set``, ``rss`` or ``peak_rss``), or ``memory_mb`` None with a
    ``memory_reason`` when no real figure can be read. Never a fabricated zero.
    """
    current = platform or sys.platform
    try:
        if current == "win32":
            size, kind = _windows_working_set_bytes(), "working_set"
        else:
            size, kind = _posix_memory_bytes()
    except Exception as exc:  # noqa: BLE001 - any failure means "no figure"
        LOG.debug("health: process memory unavailable: %s", exc)
        return {
            "memory_mb": None,
            "memory_kind": None,
            "memory_reason": f"unavailable: {type(exc).__name__}",
        }
    return {
        "memory_mb": round(size / _MIB, 1),
        "memory_kind": kind,
        "memory_reason": None,
    }


def register(app: FastAPI, deps: AppDeps) -> None:
    from showme.server import _load_function_index, _safe_import

    router = APIRouter()

    @router.get("/api/health")
    async def health() -> dict[str, Any]:
        # Per ARCH-08 P0: surface registration health so a silently-dropped
        # function module shows up as `degraded=True` instead of "ok".
        expected_min = 138
        function_count = 0
        try:
            function_count = len(_load_function_index())
        except Exception as exc:  # noqa: BLE001
            LOG.warning("health: function index load failed: %s", exc)
        degraded = function_count < expected_min
        # HNT-12: /api/health is auth-exempt, so the raw ``str(exc)`` values
        # the lifespan writes into ``*_warm_error`` keys (file paths,
        # library tracebacks) must not leak to unauthenticated local
        # callers. Reduce them to a booleans-only presence signal; the
        # token-gated /api/sidecar/info still returns full detail.
        engine_state = {
            key: (bool(value) if key.endswith("_warm_error") else value)
            for key, value in deps.boot_state.items()
        }
        return {
            "ok": True,
            "engine": engine_state,
            "function_count": function_count,
            "expected_min": expected_min,
            "degraded": degraded,
            **process_memory(),
        }

    @router.get("/api/sidecar/info")
    async def sidecar_info() -> dict[str, Any]:
        return {
            "version": "0.1.1",
            "python": sys.version,
            "platform": sys.platform,
            "engine": deps.boot_state,
        }

    @router.get("/api/sidecar/ticker")
    async def sidecar_ticker() -> dict[str, Any]:
        """Compact live summary consumed by the Rust tray.

        Every nested fetch is best-effort: failures append to warnings,
        the rest of the payload still ships.
        """
        out: dict[str, Any] = {
            "ts": datetime.now(timezone.utc).isoformat(),
            "warnings": [],
            "bot": {"running": False, "cycle": None, "mode": None},
            "portfolio": {"n_positions": 0, "daily_pnl": None, "market_value": None},
            "alerts": {"active": 0, "fired_today": 0},
        }
        try:
            bot_mod = _safe_import("showme.engine.services.bot_service")
            if bot_mod and hasattr(bot_mod, "get_state"):
                state = bot_mod.get_state()
                out["bot"] = {
                    "running": bool(state.get("running", False)),
                    "cycle": state.get("cycle"),
                    "mode": state.get("mode") or "paper",
                }
        except Exception as exc:  # noqa: BLE001
            out["warnings"].append(f"bot_service: {str(exc) or type(exc).__name__}")
        try:
            ps_mod = _safe_import("showme.engine.portfolio.state")
            if ps_mod and hasattr(ps_mod, "PortfolioState"):
                ps = ps_mod.PortfolioState()
                positions = getattr(ps, "positions", []) or []
                out["portfolio"]["n_positions"] = len(positions)
                mv = sum(
                    float(getattr(p, "quantity", 0))
                    * float(getattr(p, "avg_cost", 0))
                    for p in positions
                )
                out["portfolio"]["market_value"] = mv
        except Exception as exc:  # noqa: BLE001
            out["warnings"].append(f"portfolio: {str(exc) or type(exc).__name__}")
        try:
            ae = _safe_import("showme.engine.services.alert_engine")
            if ae and hasattr(ae, "alert_summary"):
                summary = ae.alert_summary()
                out["alerts"]["active"] = int(summary.get("active", 0))
                out["alerts"]["fired_today"] = int(summary.get("fired_today", 0))
        except Exception as exc:  # noqa: BLE001
            out["warnings"].append(f"alert_engine: {str(exc) or type(exc).__name__}")
        return out

    app.include_router(router)
