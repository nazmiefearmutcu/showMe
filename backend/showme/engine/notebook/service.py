"""BQUANT notebook actions: kernel sessions and the bundled example library.

``BQuantFunction.execute`` delegates here for every ``action`` other than the
readiness ``status``. Each response carries ``request`` ("ok" or "error") so the
pane can tell a failed request from a cell that ran and failed (``run.status``).
"""

from __future__ import annotations

import asyncio
import json
import os
import re
from pathlib import Path
from typing import Any

from showme.engine.notebook import interpreters as interpreters_mod
from showme.engine.notebook import kernel as kernel_mod

ACTIONS = (
    "kernel_start",
    "kernel_status",
    "kernel_run",
    "kernel_poll",
    "kernel_interrupt",
    "kernel_stop",
    "interpreters",
    "examples",
    "example",
)
EXAMPLE_TIERS = ("Beginner", "Intermediate", "Hard")
_EXAMPLE_NAME = re.compile(r"^[A-Za-z0-9_.-]{1,120}\.ipynb$")
SOURCE_KERNEL = "local_python_kernel"
SOURCE_EXAMPLES = "local_notebook_examples"
SOURCE_INTERPRETERS = "local_interpreter_probe"


def _same_interpreter(a: str | None, b: str | None) -> bool:
    if not a or not b:
        return False
    return os.path.normcase(os.path.abspath(a)) == os.path.normcase(os.path.abspath(b))


def _error(reason: str, **extra: Any) -> dict[str, Any]:
    return {"request": "error", "reason": reason, **extra}


def _read_notebook(path: Path) -> dict[str, Any] | None:
    try:
        parsed = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(parsed, dict) or parsed.get("nbformat") != 4 or not isinstance(parsed.get("cells"), list):
        return None
    return parsed


def _first_heading(nb: dict[str, Any]) -> str | None:
    for cell in nb.get("cells", []):
        if cell.get("cell_type") != "markdown":
            continue
        source = cell.get("source", "")
        text = "".join(source) if isinstance(source, list) else str(source)
        for line in text.splitlines():
            if line.startswith("# "):
                return line[2:].strip() or None
    return None


def list_examples(root: Path) -> list[dict[str, Any]]:
    """Bundled example notebooks with the tier and topic from their metadata.

    A notebook without a valid ``metadata.showme.tier`` is listed as Untagged
    rather than being given a tier it does not declare.
    """
    rows: list[dict[str, Any]] = []
    if not root.is_dir():
        return rows
    for path in sorted(root.glob("*.ipynb")):
        nb = _read_notebook(path)
        if nb is None:
            rows.append({"name": path.name, "title": path.stem, "tier": "Untagged", "topic": None, "cells": 0, "readable": False})
            continue
        meta = nb.get("metadata", {}).get("showme", {}) if isinstance(nb.get("metadata"), dict) else {}
        tier = meta.get("tier") if meta.get("tier") in EXAMPLE_TIERS else "Untagged"
        title = meta.get("title") if isinstance(meta.get("title"), str) and meta.get("title") else _first_heading(nb)
        topic = meta.get("topic") if isinstance(meta.get("topic"), str) and meta.get("topic") else None
        rows.append(
            {
                "name": path.name,
                "title": title or path.stem,
                "tier": tier,
                "topic": topic,
                "cells": len(nb.get("cells", [])),
                "readable": True,
            }
        )
    return rows


def load_example(root: Path, name: str) -> dict[str, Any]:
    if not _EXAMPLE_NAME.match(name or ""):
        raise ValueError("Example names are plain .ipynb file names from the examples list.")
    path = (root / name).resolve()
    if path.parent != root.resolve() or not path.is_file():
        raise FileNotFoundError(name)
    nb = _read_notebook(path)
    if nb is None:
        raise ValueError(f"{name} is not a readable nbformat 4 notebook.")
    return nb


async def run_action(action: str, params: dict[str, Any], examples_root: Path) -> dict[str, Any]:
    """Dispatch one notebook action. Returns the data payload (never raises for user errors)."""
    if action == "examples":
        rows = list_examples(examples_root)
        return {"request": "ok", "examples": rows, "tiers": list(EXAMPLE_TIERS), "count": len(rows)}

    if action == "example":
        name = str(params.get("name") or "")
        try:
            nb = load_example(examples_root, name)
        except ValueError as exc:
            return _error(str(exc))
        except FileNotFoundError:
            return _error(f"No example named {name!r} is bundled.")
        return {"request": "ok", "name": name, "notebook": nb}

    if action == "interpreters":
        # Probing runs child processes, so it leaves the event loop; results are cached for a few minutes.
        listing = await asyncio.to_thread(interpreters_mod.list_interpreters)
        return {"request": "ok", **listing}

    if action == "kernel_start":
        session_id = str(params.get("session_id") or "")
        requested = str(params.get("interpreter") or "").strip()
        chosen: str | None = None
        if requested:
            try:
                row = await asyncio.to_thread(interpreters_mod.resolve_interpreter, requested)
            except kernel_mod.KernelError as exc:
                return _error(str(exc))
            chosen = row["path"]
        session = kernel_mod.get_session(session_id)
        if session is None:
            try:
                session = kernel_mod.create_session()
            except kernel_mod.KernelError as exc:
                return _error(str(exc))
        if session.state == "stopped":
            kernel_mod.drop_session(session.session_id)
            return _error("That kernel session was stopped. Start a new one.")
        if chosen and session.alive and not _same_interpreter(session.info.get("interpreter"), chosen):
            return _error(
                "This kernel is already running under another Python environment. Stop it before choosing a different one.",
                kernel=session.describe(),
            )
        try:
            await session.start(chosen)
        except kernel_mod.KernelError as exc:
            kernel_mod.drop_session(session.session_id)
            return _error(str(exc))
        return {"request": "ok", "session_id": session.session_id, "kernel": session.describe()}

    if action == "kernel_status":
        session = kernel_mod.get_session(str(params.get("session_id") or ""))
        if session is None:
            return {"request": "ok", "session_id": None, "kernel": {"kernel_state": "not_started"}}
        return {"request": "ok", "session_id": session.session_id, "kernel": session.describe()}

    if action == "kernel_run":
        session = kernel_mod.get_session(str(params.get("session_id") or ""))
        if session is None:
            return _error("No kernel is running. Start the kernel first.", kernel={"kernel_state": "not_started"})
        code = params.get("code")
        if not isinstance(code, str):
            return _error("A cell run needs its source code as text.")
        try:
            run = session.submit(code, timeout_s=params.get("timeout_s"), cell_id=params.get("cell_id"))
        except kernel_mod.KernelError as exc:
            return _error(str(exc), kernel=session.describe())
        return {"request": "ok", "session_id": session.session_id, "run": run, "kernel": session.describe()}

    if action == "kernel_poll":
        session = kernel_mod.get_session(str(params.get("session_id") or ""))
        if session is None:
            return _error("No kernel is running.", kernel={"kernel_state": "not_started"})
        run = session.poll(str(params.get("run_id") or ""))
        if run is None:
            return _error("That run is not known to this kernel (it may have been cleared).", kernel=session.describe())
        return {"request": "ok", "session_id": session.session_id, "run": run, "kernel": session.describe()}

    if action == "kernel_interrupt":
        session = kernel_mod.get_session(str(params.get("session_id") or ""))
        if session is None:
            return _error("No kernel is running.", kernel={"kernel_state": "not_started"})
        interrupted = await session.interrupt()
        return {"request": "ok", "interrupted": interrupted, "kernel": session.describe()}

    if action == "kernel_stop":
        session = kernel_mod.drop_session(str(params.get("session_id") or ""))
        if session is None:
            return {"request": "ok", "kernel": {"kernel_state": "not_started"}}
        await session.stop()
        return {"request": "ok", "kernel": session.describe()}

    return _error(f"Unknown notebook action {action!r}. Known actions: {', '.join(ACTIONS)}.")


def sources_for(action: str) -> list[str]:
    if action in ("examples", "example"):
        return [SOURCE_EXAMPLES]
    if action == "interpreters":
        return [SOURCE_INTERPRETERS]
    return [SOURCE_KERNEL]
