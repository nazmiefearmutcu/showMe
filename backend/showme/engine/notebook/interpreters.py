"""Detect Python interpreters that can run notebook cells. Nothing is installed.

Candidates are, in order: the backend's own interpreter (source checkouts only;
a frozen sidecar's executable is not Python), every interpreter the Windows
``py`` launcher lists, and ``python3`` / ``python`` on PATH. Each candidate is
probed with a short child process that reports its version and whether numpy
and pandas import there. A candidate that does not run is listed as unusable
with the reason, never silently dropped.

Only interpreters returned by ``list_interpreters`` can be chosen for a kernel,
so a kernel never starts from a path the user typed in.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
import time
from collections.abc import Callable, Iterable
from datetime import datetime, timezone
from typing import Any

from showme.engine.notebook import kernel as _kernel_mod

PROBE_TIMEOUT_S = 20.0
CACHE_TTL_S = 300.0
ONE_ONLY_NOTE = (
    "Only one Python interpreter was found on this machine, so there is no other environment to choose. "
    "Install another Python with numpy or pandas to compare environments."
)
NONE_NOTE = "No Python interpreter could be started, so notebook cells cannot run."

# Printed as one JSON line. Imports only report availability; nothing is installed.
PROBE_SCRIPT = (
    "import json, sys\n"
    "out = {'version': '.'.join(str(p) for p in sys.version_info[:3]), 'numpy': None, 'pandas': None}\n"
    "for name in ('numpy', 'pandas'):\n"
    "    try:\n"
    "        mod = __import__(name)\n"
    "        out[name] = str(getattr(mod, '__version__', None) or 'unknown')\n"
    "    except Exception:\n"
    "        out[name] = None\n"
    "print(json.dumps(out))\n"
)

_PY_LAUNCHER_LINE = re.compile(r"^\s*-\S+\s+\*?\s*(?P<path>\S.*?python[w]?\.exe)\s*$", re.IGNORECASE)

ProbeFn = Callable[[str], dict[str, Any]]
_cache: dict[str, Any] = {"at": 0.0, "rows": None, "as_of": None}


def _norm(path: str) -> str:
    return os.path.normcase(os.path.abspath(path))


def parse_launcher_listing(text: str | None) -> list[str]:
    """Interpreter paths from the output of ``py -0p`` (one interpreter per line)."""
    paths: list[str] = []
    for line in (text or "").splitlines():
        match = _PY_LAUNCHER_LINE.match(line)
        if match:
            paths.append(match.group("path").strip())
    return paths


def _launcher_listing() -> str | None:
    if os.name != "nt":
        return None
    launcher = shutil.which("py")
    if not launcher:
        return None
    try:
        done = subprocess.run([launcher, "-0p"], capture_output=True, text=True, timeout=5, check=False)
    except (OSError, subprocess.SubprocessError):
        return None
    return done.stdout if done.returncode == 0 else None


def candidate_paths(launcher_text: str | None = None) -> list[tuple[str, str]]:
    """(path, origin) pairs, de-duplicated by normalised path.

    ``launcher_text`` is the ``py -0p`` output; it is read from the launcher when omitted.
    """
    if launcher_text is None:
        launcher_text = _launcher_listing()
    found: list[tuple[str, str]] = []
    if not getattr(sys, "frozen", False):
        found.append((sys.executable, "backend interpreter"))
    for path in parse_launcher_listing(launcher_text):
        found.append((path, "py launcher"))
    for name in ("python3", "python"):
        located = shutil.which(name)
        if located:
            found.append((located, f"PATH ({name})"))
    seen: set[str] = set()
    unique: list[tuple[str, str]] = []
    for path, origin in found:
        key = _norm(path)
        if key in seen:
            continue
        seen.add(key)
        unique.append((path, origin))
    return unique


def probe_interpreter(path: str) -> dict[str, Any]:
    """Run the probe script in ``path``. Returns the parsed report, or ``{"error": reason}``."""
    env = dict(os.environ)
    env["PYTHONIOENCODING"] = "utf-8"
    try:
        done = subprocess.run(
            [path, "-c", PROBE_SCRIPT],
            capture_output=True,
            text=True,
            timeout=PROBE_TIMEOUT_S,
            env=env,
            check=False,
        )
    except subprocess.TimeoutExpired:
        return {"error": f"did not answer within {int(PROBE_TIMEOUT_S)} seconds"}
    except OSError as exc:
        return {"error": f"could not start ({type(exc).__name__})"}
    if done.returncode != 0:
        return {"error": f"exited with code {done.returncode}"}
    lines = [line for line in done.stdout.splitlines() if line.strip()]
    if not lines:
        return {"error": "printed no version report"}
    try:
        report = json.loads(lines[-1])
    except ValueError:
        return {"error": "printed an unreadable version report"}
    if not isinstance(report, dict) or not report.get("version"):
        return {"error": "printed an unreadable version report"}
    return report


def detect(candidates: Iterable[tuple[str, str]], probe: ProbeFn) -> list[dict[str, Any]]:
    """Probe each candidate. A candidate that fails stays in the list, marked unusable."""
    rows: list[dict[str, Any]] = []
    for path, origin in candidates:
        report = probe(path)
        if "error" in report:
            rows.append(
                {
                    "path": path,
                    "origin": origin,
                    "usable": False,
                    "version": None,
                    "numpy": None,
                    "pandas": None,
                    "reason": str(report["error"]),
                }
            )
            continue
        rows.append(
            {
                "path": path,
                "origin": origin,
                "usable": True,
                "version": str(report.get("version")),
                "numpy": report.get("numpy"),
                "pandas": report.get("pandas"),
                "reason": None,
            }
        )
    return rows


def list_interpreters(
    *,
    refresh: bool = False,
    candidates: Iterable[tuple[str, str]] | None = None,
    probe: ProbeFn | None = None,
) -> dict[str, Any]:
    """The detected interpreters with an as-of time.

    Results are cached for a few minutes. ``refresh`` re-probes now. Injected
    ``candidates``/``probe`` (used by tests) bypass the cache entirely.
    """
    injected = candidates is not None or probe is not None
    now = time.monotonic()
    cached = _cache["rows"]
    if not refresh and not injected and cached is not None and now - _cache["at"] < CACHE_TTL_S:
        rows = cached
        as_of = _cache["as_of"]
    else:
        pairs = list(candidates) if candidates is not None else candidate_paths()
        rows = detect(pairs, probe or probe_interpreter)
        as_of = datetime.now(timezone.utc).isoformat(timespec="seconds")
        if not injected:
            _cache.update({"at": now, "rows": rows, "as_of": as_of})
    usable = [row for row in rows if row["usable"]]
    if not usable:
        note: str | None = NONE_NOTE
    elif len(usable) == 1:
        note = ONE_ONLY_NOTE
    else:
        note = None
    return {
        "interpreters": rows,
        "count": len(rows),
        "usable_count": len(usable),
        "as_of": as_of,
        "note": note,
        "source": "local interpreter probe (no packages installed)",
    }


def resolve_interpreter(path: str, listing: dict[str, Any] | None = None) -> dict[str, Any]:
    """The detected row for ``path``.

    Raises ``KernelError`` when the path is not in the detected list or its row
    is unusable. The caller passes ``listing`` to reuse one detection pass.
    """
    listing = listing if listing is not None else list_interpreters()
    wanted = _norm(path or "")
    for row in listing["interpreters"]:
        if _norm(row["path"]) == wanted:
            if not row["usable"]:
                raise _kernel_mod.KernelError(
                    f"That interpreter cannot run cells ({row.get('reason') or 'unknown reason'}). Choose another one."
                )
            return row
    raise _kernel_mod.KernelError(
        "That interpreter is not in the detected list. Refresh the environment list and choose one from it."
    )
