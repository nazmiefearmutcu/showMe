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
from datetime import date, timedelta
from pathlib import Path
from typing import Any

import httpx

LOG = logging.getLogger("showme.awareness")

DEFAULT_AWARENESS_URL = "http://127.0.0.1:8086"
REQUEST_TIMEOUT = 6.0
AUTOSTART_WAIT_S = 8.0  # then report "starting" instead of stalling the caller
AUTOSTART_COOLDOWN_S = 120.0
# A get() that has to autostart Awareness answers within this budget, waits and retry included. It stays below
# the server's per-function timeout (SHOWME_FUNCTION_TIMEOUT_SECONDS, 14 s), so a pane says "starting" instead of
# "function timed out".
CALL_BUDGET_S = 12.0


def _monotonic() -> float:
    """The autostart clock (a seam for tests; time.monotonic itself also drives the event loop)."""
    return time.monotonic()
PROVIDER_NAME = "awareness"
ECONOMIC_WINDOW_DAYS = 120
STALE_STATES = frozenset({"down", "degraded", "never"})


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
        return list(dict.fromkeys(p.get("provider", "?") for p in self.providers if p.get("status") in STALE_STATES))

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
        # loop), so no asyncio.Lock guards autostart (one is bound to a single loop). The launch decision (cooldown
        # check and stamp) and the launch state are guarded by a thread lock that is never held across an await:
        # exactly one caller launches, and every other caller, on any loop, waits for that launch concurrently
        # instead of queueing behind the launcher's start-up wait (which pushed panes past the function timeout).
        self._autostart_guard = threading.Lock()
        self._launching = False  # a caller is between the cooldown stamp and the end of Popen
        self._launch_started_at: float | None = None  # when the last successful Popen happened
        # The launched process, so a child that exits at once is reported as "failed to start", not "starting".
        self._launch_proc: subprocess.Popen[bytes] | None = None
        self._launch_label: str | None = None
        self._launch_log: Path | None = None
        # Why the last autostart did not produce a running service (starting / not installed / failed).
        self._autostart_note: str | None = None

    async def _request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        json: Any = None,
        timeout: float | None = None,
    ) -> AwarenessResponse:
        url = f"{self.base_url}{path}"
        clean = {k: v for k, v in (params or {}).items() if v not in (None, "", [], ())}
        for key, value in list(clean.items()):
            if isinstance(value, (list, tuple, set)):
                clean[key] = ",".join(str(v) for v in value)
            elif isinstance(value, bool):
                clean[key] = "true" if value else "false"
        started = time.perf_counter()
        async with httpx.AsyncClient(timeout=self.timeout if timeout is None else timeout, transport=self._transport) as client:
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
        meta = payload.get("meta")
        if meta is None:
            meta = {}
        if (not isinstance(meta, dict)
                or not isinstance(meta.get("providers", []), list)
                or any(not isinstance(p, dict) for p in meta.get("providers", []))
                or not isinstance(meta.get("notes", []), list)):
            raise AwarenessUnavailable(f"awareness returned invalid metadata for {path}")
        return AwarenessResponse(data=payload["data"], meta=meta, url=str(response.url), elapsed_ms=elapsed)

    async def get(self, path: str, params: dict[str, Any] | None = None) -> AwarenessResponse:
        """GET ``/v1/markets{path}``; autostarts the service once if it is not running."""
        full = f"/v1/markets{path}" if not path.startswith("/v1/") else path
        query = dict(params or {})
        if full == "/v1/markets/calendar/economic":
            try:
                start = date.fromisoformat(str(query.get("from", "")))
                end = date.fromisoformat(str(query.get("to", "")))
            except ValueError:
                pass  # Invalid/missing dates remain the service's validation responsibility.
            else:
                if (end - start).days > ECONOMIC_WINDOW_DAYS:
                    return await self._economic_windows(full, query, start, end)
        return await self._get(full, query)

    async def _economic_windows(self, path: str, query: dict[str, Any], start: date, end: date) -> AwarenessResponse:
        """Read the entire requested window, respecting the service's inclusive date bounds.

        All chunks must answer; a failed chunk must never look like complete coverage.
        Calls are sequential to bound local-service load even for a large requested range.
        """
        started = time.perf_counter()
        responses: list[AwarenessResponse] = []
        windows: list[dict[str, Any]] = []
        cursor = start
        while cursor <= end:
            stop = min(cursor + timedelta(days=ECONOMIC_WINDOW_DAYS), end)
            params = {**query, "from": cursor.isoformat(), "to": stop.isoformat()}
            try:
                resp = await self._get(path, params)
            except AwarenessUnavailable as exc:
                raise AwarenessUnavailable(
                    f"{exc.reason} (window {cursor.isoformat()} to {stop.isoformat()})",
                    status_code=exc.status_code,
                ) from exc
            if not isinstance(resp.data, list):
                raise AwarenessUnavailable(f"awareness returned an invalid economic calendar for {path}")
            responses.append(resp)
            windows.append({"from": cursor.isoformat(), "to": stop.isoformat()})
            if stop == end:
                break
            cursor = stop + timedelta(days=1)

        rows: list[Any] = []
        ids: set[str] = set()
        providers: dict[tuple[str, str], dict[str, Any]] = {}
        notes: list[str] = []
        generated: list[str] = []
        for resp in responses:
            for row in resp.data:
                key = str(row.get("id") or "") if isinstance(row, dict) else ""
                if key and key in ids:
                    continue
                if key:
                    ids.add(key)
                rows.append(row)
            for provider in resp.providers:
                # Retain failing health from any chunk instead of overwriting it with a later OK.
                providers[(str(provider.get("provider")), str(provider.get("status")))] = provider
            notes.extend(n for n in resp.notes if n not in notes)
            if resp.generated_at:
                generated.append(resp.generated_at)
        rows.sort(key=lambda row: str(row.get("scheduled_at") or "") if isinstance(row, dict) else "")
        meta = {**responses[0].meta, "count": len(rows), "providers": list(providers.values()),
                "notes": notes, "filters": query, "request_windows": windows,
                "generated_at": min(generated) if generated else None}
        return AwarenessResponse(rows, meta, url=f"{self.base_url}{path}",
                                 elapsed_ms=(time.perf_counter() - started) * 1000)

    async def _get(self, full: str, params: dict[str, Any] | None = None) -> AwarenessResponse:
        started = _monotonic()
        try:
            response = await self._request("GET", full, params=params)
            self._autostart_note = None  # it answers: an old "starting" note no longer applies
            return response
        except (httpx.ConnectError, httpx.ConnectTimeout) as exc:
            deadline = started + CALL_BUDGET_S
            if await self._try_autostart(deadline):
                remaining = deadline - _monotonic()
                if remaining < 1.0:
                    raise AwarenessUnavailable(
                        "Awareness has just started and is still loading; retry shortly."
                    ) from exc
                try:
                    # The retry gets only what is left of the call's budget, so the pane never hits its timeout
                    # (wait_for bounds the wall clock; httpx's timeout alone is per phase).
                    share = min(self.timeout, remaining)
                    return await asyncio.wait_for(
                        self._request("GET", full, params=params, timeout=share), share
                    )
                except (httpx.HTTPError, asyncio.TimeoutError) as retry_exc:
                    # A timeout can carry an empty message: name the exception type instead.
                    raise AwarenessUnavailable(
                        f"awareness service did not answer after autostart: {str(retry_exc) or type(retry_exc).__name__}"
                    ) from retry_exc
            raise AwarenessUnavailable(
                self._current_note()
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

    async def healthz(self, timeout: float = 2.0) -> dict[str, Any] | None:
        """``/healthz`` or None; never takes longer than ``timeout`` (httpx's timeout is per phase, so it is bounded)."""
        async def probe() -> dict[str, Any] | None:
            async with httpx.AsyncClient(timeout=timeout, transport=self._transport) as client:
                response = await client.get(f"{self.base_url}/healthz")
            return response.json() if response.status_code == 200 else None

        try:
            return await asyncio.wait_for(probe(), timeout)
        except Exception:  # noqa: BLE001 - probe only (refused, timed out, bad JSON)
            return None

    def _child_failure(self) -> str | None:
        """Why the launched process is gone, if it exited (it never served, or it crashed)."""
        proc = self._launch_proc
        if proc is None:
            return None
        code = proc.poll()
        if code is None:
            return None
        where = f"; see {self._launch_log}" if self._launch_log else ""
        return f"Awareness failed to start ({self._launch_label}): it exited with code {code}{where}"

    def _current_note(self) -> str | None:
        """The reason to show when the service is not answering: a dead child beats a stale "starting" note."""
        return self._child_failure() or self._autostart_note

    def _up(self) -> bool:
        self._autostart_note = None
        return True

    async def _probe_until(self, deadline: float) -> bool:
        """One pause and one probe that both fit before ``deadline``; False when no time is left or it is down."""
        remaining = deadline - _monotonic()
        if remaining <= 0.1:
            return False
        await asyncio.sleep(min(0.5, remaining))
        remaining = deadline - _monotonic()
        return remaining > 0.05 and bool(await self.healthz(timeout=min(2.0, remaining)))

    async def _wait_until_up(self, deadline: float) -> bool:
        """Probe until ``deadline`` without overshooting it; stops early when the launched process exits."""
        while deadline - _monotonic() > 0.1:
            if self._child_failure():
                return False
            if await self._probe_until(deadline):
                return self._up()
        return False

    async def _wait_for_other_launch(self, call_deadline: float) -> bool:
        """Wait, as the launcher does, for a launch another caller (on any loop) has under way.

        Waits until that launch's start-up deadline (its stamp plus ``AUTOSTART_WAIT_S``) or this call's own
        deadline, whichever comes first. A launch that never happened (not installed, Popen failed), an older one,
        or a launched process that exited returns at once.
        """
        while True:
            with self._autostart_guard:
                launching = self._launching
                started = self._launch_started_at
                stamp = self._last_autostart
            if stamp is None:
                return False
            if not launching and (started is None or started < stamp):
                return False  # the current attempt ended without a process
            if not launching and self._child_failure():
                return False
            deadline = min(stamp + AUTOSTART_WAIT_S, call_deadline)
            if deadline - _monotonic() <= 0.1:
                return False
            if await self._probe_until(deadline):
                return self._up()

    def _end_launch(self, started: bool, previous_stamp: float | None) -> None:
        with self._autostart_guard:
            self._launching = False
            if started:
                self._launch_started_at = _monotonic()
            else:
                # Nothing was launched (not installed, Popen failed): no cooldown, so installing Awareness or fixing
                # the path takes effect on the next call instead of two minutes later.
                self._last_autostart = previous_stamp

    async def _try_autostart(self, call_deadline: float | None = None) -> bool:
        if not self._autostart or self._transport is not None:
            return False
        deadline_cap = call_deadline if call_deadline is not None else _monotonic() + CALL_BUDGET_S
        if await self.healthz(timeout=max(0.1, min(2.0, deadline_cap - _monotonic()))):
            return self._up()
        now = _monotonic()
        with self._autostart_guard:  # never held across an await
            previous = self._last_autostart
            cooling = previous is not None and now - previous < AUTOSTART_COOLDOWN_S
            if not cooling:
                self._last_autostart = now
                self._launching = True
                # A new attempt: forget the previous child, so its exit never hides this attempt's own reason.
                self._launch_proc = None
                self._launch_label = None
                self._launch_log = None
        if cooling:
            # Another caller launched it moments ago: wait for it instead of failing at once with "not running".
            return await self._wait_for_other_launch(deadline_cap)
        launched = False
        try:  # the finally ends the launch state on every path, so a waiter is never left waiting on it
            port = self.base_url.rsplit(":", 1)[-1].split("/")[0]
            plan = _launch_plan(port)
            if isinstance(plan, str):
                if plan != self._autostart_note:  # once per reason, not on every pane call
                    LOG.warning("awareness autostart skipped: %s", plan)
                self._autostart_note = plan
                return False
            try:
                plan.log_dir.mkdir(parents=True, exist_ok=True)
                log_path = plan.log_dir / "service.log"
                log_file = open(log_path, "ab")  # noqa: SIM115 - handed to the child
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
                proc = subprocess.Popen(plan.argv, **kwargs)  # noqa: S603 - fixed argv, local binaries
                LOG.info("awareness-markets autostarted (%s) on port %s", plan.label, port)
            except OSError as exc:
                LOG.warning("awareness autostart failed: %s", exc)
                self._autostart_note = f"Awareness failed to start ({plan.label}): {exc}"
                return False
            self._launch_proc = proc if hasattr(proc, "poll") else None
            self._launch_label = plan.label
            self._launch_log = log_path
            # Set before waiting, so a caller that arrives meanwhile reports "starting", not "not running".
            self._autostart_note = (
                f"Awareness is starting ({plan.label}); its first run loads the language models, so data "
                "appears within a minute or two. Retry shortly."
            )
            launched = True
        finally:
            self._end_launch(started=launched, previous_stamp=previous)
        if await self._wait_until_up(min(now + AUTOSTART_WAIT_S, deadline_cap)):
            return True
        return False


_CLIENT: AwarenessClient | None = None


_CLIENT_LOCK = threading.Lock()


def get_awareness_client() -> AwarenessClient:
    """Process-wide client (base URL read once per process).

    Created under a lock: two event loops asking at once must share one client, or each would launch its own
    Awareness (the launch guard and cooldown live on the client).
    """
    global _CLIENT  # noqa: PLW0603 - module-level singleton by design
    client = _CLIENT
    if client is not None and client.base_url == awareness_base_url():
        return client
    with _CLIENT_LOCK:
        if _CLIENT is None or _CLIENT.base_url != awareness_base_url():
            _CLIENT = AwarenessClient()
        return _CLIENT
