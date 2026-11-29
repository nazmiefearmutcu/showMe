r"""HTTP client for the local ``awareness-markets`` service.

* Base URL: ``SHOWME_AWARENESS_URL`` (default ``http://127.0.0.1:8086``).
* Autostart (default on, ``SHOWME_AWARENESS_AUTOSTART=0`` disables): when the
  service is not reachable the client launches it detached and waits briefly:
  - the installed app (a frozen sidecar) starts the ``awareness-markets`` bundle the
    installer ships next to it (``SHOWME_AWARENESS_EXE`` overrides the path), with its
    data and model cache in a per-user folder (``SHOWME_AWARENESS_DATA_DIR``, default
    ``%LOCALAPPDATA%\showme\awareness``);
  - a development setup starts ``python -m awareness.markets.app`` from an awareness
    checkout with a virtualenv (``SHOWME_AWARENESS_HOME``, default ``~/awareness``).
  When the service does not answer yet, the unavailable reason says whether it is
  starting, not installed, or failed to start.
* Honesty contract: the client never fabricates data. Failures raise
  :class:`AwarenessUnavailable` with a human-readable reason; functions turn that
  into a ``provider_unavailable`` status.
"""

from __future__ import annotations

import asyncio
import logging
import os
import subprocess
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import httpx

LOG = logging.getLogger("showme.awareness")

DEFAULT_AWARENESS_URL = "http://127.0.0.1:8086"
REQUEST_TIMEOUT = 6.0
AUTOSTART_WAIT_S = 8.0  # then report "starting" instead of stalling the caller
AUTOSTART_COOLDOWN_S = 120.0
PROVIDER_NAME = "awareness"


def awareness_base_url() -> str:
    return os.environ.get("SHOWME_AWARENESS_URL", DEFAULT_AWARENESS_URL).rstrip("/")


def _autostart_enabled() -> bool:
    raw = os.environ.get("SHOWME_AWARENESS_AUTOSTART", "1").strip().lower()
    return raw not in {"0", "false", "no", "off"}


def awareness_home() -> Path:
    override = os.environ.get("SHOWME_AWARENESS_HOME")
    return Path(override).expanduser() if override else Path.home() / "awareness"


def awareness_data_dir() -> Path:
    """Per-user, writable folder for the bundled service (its SQLite store and model cache)."""
    override = os.environ.get("SHOWME_AWARENESS_DATA_DIR")
    if override:
        return Path(override).expanduser()
    base = os.environ.get("LOCALAPPDATA")
    root = Path(base) if base else Path.home() / ".local" / "share"
    return root / "showme" / "awareness"


def bundled_awareness_exe() -> Path | None:
    """The awareness-markets sidecar the showme installer ships, if there is one.

    ``SHOWME_AWARENESS_EXE`` overrides. A frozen showme sidecar runs from
    ``<resources>/binaries/showme-backend/``; the Awareness bundle sits beside it in
    ``<resources>/binaries/awareness-markets/``.
    """
    name = "awareness-markets.exe" if sys.platform == "win32" else "awareness-markets"
    override = os.environ.get("SHOWME_AWARENESS_EXE")
    if override:
        path = Path(override).expanduser()
        return path if path.exists() else None
    if not getattr(sys, "frozen", False):
        return None
    exe_dir = Path(sys.executable).resolve().parent
    for candidate in (exe_dir.parent / "awareness-markets" / name, exe_dir / "awareness-markets" / name):
        if candidate.exists():
            return candidate
    return None


@dataclass
class _LaunchPlan:
    argv: list[str]
    cwd: Path
    log_dir: Path
    env: dict[str, str]
    label: str


def _launch_plan(port: str) -> _LaunchPlan | str:
    """How to start Awareness here, or the reason it cannot be started.

    The installed app prefers its bundled sidecar; a development setup prefers the
    checkout (it is what the developer is editing).
    """
    home = awareness_home()
    python = _awareness_python(home)
    bundled = bundled_awareness_exe()
    frozen = bool(getattr(sys, "frozen", False))
    if bundled is not None and (frozen or python is None):
        data_dir = awareness_data_dir()
        env = {"AW_MARKETS_DATA_DIR": str(data_dir), "HF_HOME": str(data_dir / "hf")}
        return _LaunchPlan([str(bundled), "--port", port], data_dir, data_dir, env, f"bundled {bundled}")
    if python is not None:
        return _LaunchPlan(
            [str(python), "-m", "awareness.markets.app", "--port", port],
            home, home / "data" / "markets", {}, f"checkout {home}",
        )
    return (
        "Awareness is not installed: the installer's awareness-markets bundle was not found and there is no "
        f"awareness checkout with a virtualenv at {home} (set SHOWME_AWARENESS_HOME or SHOWME_AWARENESS_EXE)"
    )


def _awareness_python(home: Path) -> Path | None:
    for candidate in (
        home / ".venv" / "Scripts" / "python.exe",
        home / ".venv" / "bin" / "python",
    ):
        if candidate.exists():
            return candidate
    return None


def _describe(exc: BaseException) -> str:
    """``Type: message``, or just ``Type`` when the exception carries no message (e.g. a timeout)."""
    text = str(exc)
    return f"{type(exc).__name__}: {text}" if text else type(exc).__name__


class AwarenessUnavailable(RuntimeError):
    """The awareness service could not answer; ``reason`` is safe to show in the UI."""

    def __init__(self, reason: str, *, status_code: int | None = None) -> None:
        super().__init__(reason)
        self.reason = reason
        self.status_code = status_code


@dataclass
class AwarenessResponse:
    """A decoded ``{"data", "meta"}`` envelope from awareness."""

    data: Any
    meta: dict[str, Any] = field(default_factory=dict)
    url: str = ""
    elapsed_ms: float = 0.0

    @property
    def providers(self) -> list[dict[str, Any]]:
        return list(self.meta.get("providers") or [])

    @property
    def notes(self) -> list[str]:
        return [str(n) for n in (self.meta.get("notes") or [])]

    @property
    def stale_providers(self) -> list[str]:
        return [p.get("provider", "?") for p in self.providers if p.get("status") in {"down", "degraded"}]

    @property
    def generated_at(self) -> str | None:
        value = self.meta.get("generated_at")
        return str(value) if value else None

    def provenance(self) -> dict[str, Any]:
        """Compact provenance block for FunctionResult.metadata."""
        return {
            "provider": PROVIDER_NAME,
            "service_url": awareness_base_url(),
            "generated_at": self.generated_at,
            "providers": self.providers,
            "notes": self.notes,
        }


class AwarenessClient:
    def __init__(
        self,
        base_url: str | None = None,
        *,
        timeout: float = REQUEST_TIMEOUT,
        transport: httpx.AsyncBaseTransport | None = None,
        autostart: bool | None = None,
    ) -> None:
        self.base_url = (base_url or awareness_base_url()).rstrip("/")
        self.timeout = timeout
        self._transport = transport
        self._autostart = _autostart_enabled() if autostart is None else autostart
        # None until the first launch attempt. (Not 0.0: on Windows time.monotonic() counts from boot, so a 0.0
        # stamp blocked the first autostart of an app started within the cooldown of boot, e.g. at login.)
        self._last_autostart: float | None = None
        # The process-wide client is used from more than one event loop (the function worker loop and the server
        # loop), and an asyncio.Lock is bound to one loop. Each loop gets its own lock, kept for the client's
        # lifetime (a contended lock references its loop; the app has two long-lived loops). The launch decision
        # (cooldown check and stamp) and the launch state are guarded by a thread lock, never held across an await,
        # so two loops never launch two services.
        self._autostart_locks: dict[asyncio.AbstractEventLoop, asyncio.Lock] = {}
        self._autostart_guard = threading.Lock()
        self._launching = False  # a caller is between the cooldown stamp and the end of Popen
        self._launch_started_at: float | None = None  # when the last successful Popen happened
        # Why the last autostart did not produce a running service (starting / not installed / failed).
        self._autostart_note: str | None = None

    async def _request(self, method: str, path: str, *, params: dict[str, Any] | None = None, json: Any = None) -> AwarenessResponse:
        url = f"{self.base_url}{path}"
        clean = {k: v for k, v in (params or {}).items() if v not in (None, "", [], ())}
        for key, value in list(clean.items()):
            if isinstance(value, (list, tuple, set)):
                clean[key] = ",".join(str(v) for v in value)
            elif isinstance(value, bool):
                clean[key] = "true" if value else "false"
        started = time.perf_counter()
        async with httpx.AsyncClient(timeout=self.timeout, transport=self._transport) as client:
            response = await client.request(method, url, params=clean, json=json)
        elapsed = (time.perf_counter() - started) * 1000
        if response.status_code >= 400:
            detail = ""
            try:
                detail = str(response.json().get("detail", ""))
            except Exception:  # noqa: BLE001 - non-JSON error body
                detail = response.text[:200]
            raise AwarenessUnavailable(
                f"awareness answered HTTP {response.status_code} for {path}: {detail}".strip(),
                status_code=response.status_code,
            )
        try:
            payload = response.json()
        except ValueError as exc:
            raise AwarenessUnavailable(f"awareness returned non-JSON for {path}") from exc
        if not isinstance(payload, dict) or "data" not in payload:
            raise AwarenessUnavailable(f"awareness returned an unexpected payload for {path}")
        return AwarenessResponse(data=payload["data"], meta=payload.get("meta") or {}, url=str(response.url), elapsed_ms=elapsed)

    async def get(self, path: str, params: dict[str, Any] | None = None) -> AwarenessResponse:
        """GET ``/v1/markets{path}``; autostarts the service once if it is not running."""
        full = f"/v1/markets{path}" if not path.startswith("/v1/") else path
        try:
            return await self._request("GET", full, params=params)
        except (httpx.ConnectError, httpx.ConnectTimeout) as exc:
            if await self._try_autostart():
                try:
                    return await self._request("GET", full, params=params)
                except httpx.HTTPError as retry_exc:
                    # A timeout can carry an empty message: name the exception type instead.
                    raise AwarenessUnavailable(
                        f"awareness service did not answer after autostart: {str(retry_exc) or type(retry_exc).__name__}"
                    ) from retry_exc
            raise AwarenessUnavailable(
                self._autostart_note
                or f"awareness service is not running at {self.base_url} (autostart is off or cooling down)"
            ) from exc
        except httpx.TimeoutException as exc:
            raise AwarenessUnavailable(f"awareness service timed out after {self.timeout:.0f}s for {full}") from exc
        except httpx.HTTPError as exc:
            raise AwarenessUnavailable(f"awareness request failed: {_describe(exc)}") from exc

    async def post(self, path: str, body: Any) -> AwarenessResponse:
        full = f"/v1/markets{path}"
        try:
            return await self._request("POST", full, json=body)
        except httpx.HTTPError as exc:
            raise AwarenessUnavailable(f"awareness request failed: {_describe(exc)}") from exc

    async def healthz(self) -> dict[str, Any] | None:
        try:
            async with httpx.AsyncClient(timeout=2.0, transport=self._transport) as client:
                response = await client.get(f"{self.base_url}/healthz")
            return response.json() if response.status_code == 200 else None
        except Exception:  # noqa: BLE001 - probe only
            return None

    def _loop_lock(self) -> asyncio.Lock:
        """This event loop's autostart lock (an asyncio.Lock must not be shared across loops)."""
        loop = asyncio.get_running_loop()
        with self._autostart_guard:
            lock = self._autostart_locks.get(loop)
            if lock is None:
                lock = asyncio.Lock()
                self._autostart_locks[loop] = lock
        return lock

    async def _wait_until_up(self, deadline: float) -> bool:
        while time.monotonic() < deadline:
            await asyncio.sleep(0.5)
            if await self.healthz():
                return True
        return False

    async def _wait_for_other_launch(self) -> bool:
        """Wait for a launch another caller (possibly on another loop) has under way, as that caller does.

        Waits only while that launch is still being started or its own start-up wait has not run out; a launch
        that never happened (not installed, Popen failed) or an old one returns at once.
        """
        while True:
            with self._autostart_guard:
                launching = self._launching
                started = self._launch_started_at
            if not launching and (started is None or time.monotonic() >= started + AUTOSTART_WAIT_S):
                return False
            await asyncio.sleep(0.5)
            if await self.healthz():
                return True

    def _end_launch(self, started: bool) -> None:
        with self._autostart_guard:
            self._launching = False
            if started:
                self._launch_started_at = time.monotonic()

    async def _try_autostart(self) -> bool:
        if not self._autostart or self._transport is not None:
            return False
        async with self._loop_lock():
            if await self.healthz():
                return True
            now = time.monotonic()
            with self._autostart_guard:
                launched_at = self._last_autostart
                cooling = launched_at is not None and now - launched_at < AUTOSTART_COOLDOWN_S
                if not cooling:
                    self._last_autostart = now
                    self._launching = True
            if cooling:
                # Another caller launched it moments ago: wait for it instead of failing at once with "not running".
                return await self._wait_for_other_launch()
            launched = False
            try:  # the finally ends the launch state on every path, so a waiter is never left waiting on it
                port = self.base_url.rsplit(":", 1)[-1].split("/")[0]
                plan = _launch_plan(port)
                if isinstance(plan, str):
                    LOG.warning("awareness autostart skipped: %s", plan)
                    self._autostart_note = plan
                    return False
                try:
                    plan.log_dir.mkdir(parents=True, exist_ok=True)
                    log_file = open(plan.log_dir / "service.log", "ab")  # noqa: SIM115 - handed to the child
                    kwargs: dict[str, Any] = {
                        "cwd": str(plan.cwd),
                        "stdout": log_file,
                        "stderr": subprocess.STDOUT,
                        "stdin": subprocess.DEVNULL,
                        "env": {**os.environ, **plan.env},
                    }
                    if sys.platform == "win32":
                        kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.DETACHED_PROCESS  # type: ignore[attr-defined]
                    else:
                        kwargs["start_new_session"] = True
                    subprocess.Popen(plan.argv, **kwargs)  # noqa: S603 - fixed argv, local binaries
                    LOG.info("awareness-markets autostarted (%s) on port %s", plan.label, port)
                except OSError as exc:
                    LOG.warning("awareness autostart failed: %s", exc)
                    self._autostart_note = f"Awareness failed to start ({plan.label}): {exc}"
                    return False
                # Set before waiting, so a caller that arrives meanwhile reports "starting", not "not running".
                self._autostart_note = (
                    f"Awareness is starting ({plan.label}); its first run loads the language models, so data "
                    "appears within a minute or two. Retry shortly."
                )
                launched = True
            finally:
                self._end_launch(started=launched)
            if await self._wait_until_up(time.monotonic() + AUTOSTART_WAIT_S):
                self._autostart_note = None
                return True
            return False


_CLIENT: AwarenessClient | None = None


def get_awareness_client() -> AwarenessClient:
    """Process-wide client (base URL read once per process)."""
    global _CLIENT  # noqa: PLW0603 - module-level singleton by design
    if _CLIENT is None or _CLIENT.base_url != awareness_base_url():
        _CLIENT = AwarenessClient()
    return _CLIENT
