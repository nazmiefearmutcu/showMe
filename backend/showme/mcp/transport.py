"""MCP transports: stdio subprocess and streamable HTTP (JSON or SSE replies).

Both transports expose the same surface used by ``McpClient``:

  start()                       - open the pipe or process (no-op for HTTP)
  request(message, timeout)     - send a JSON-RPC request, return its response
  notify(message)               - send a JSON-RPC notification
  alive()                       - False once the process has exited
  close()                       - graceful shutdown, then kill (process tree)

The stdio transport owns a reader thread (stdout, JSON lines) and a stderr
thread; both feed ``on_log`` so the manager can keep a bounded log buffer.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import threading
import urllib.error
import urllib.request
from collections.abc import Callable, Mapping
from typing import Any
from urllib.parse import urlsplit

from showme.mcp.jsonrpc import McpError, error_reply, is_response, is_server_request, METHOD_NOT_FOUND

LogSink = Callable[[str, str], None]
Opener = Callable[[str, str, dict[str, str], bytes | None, float], tuple[int, dict[str, str], bytes]]

_MAX_HTTP_BODY = 16 * 1024 * 1024
_MAX_LINE_BYTES = 8 * 1024 * 1024
_CLOSE_GRACE_SECONDS = 2.0


class _Waiter:
    __slots__ = ("event", "message")

    def __init__(self) -> None:
        self.event = threading.Event()
        self.message: dict[str, Any] | None = None


def _kill_tree(proc: subprocess.Popen[bytes]) -> None:
    """Kill a process and, on Windows, its children (npx/uvx spawn trees)."""
    if proc.poll() is not None:
        return
    if os.name == "nt":
        try:
            subprocess.run(
                ["taskkill", "/T", "/F", "/PID", str(proc.pid)],
                capture_output=True,
                timeout=10,
                check=False,
            )
        except (OSError, subprocess.SubprocessError):
            proc.kill()
    else:
        proc.kill()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        pass


class StdioTransport:
    """Runs an MCP server as a child process and speaks JSON lines over its pipes."""

    kind = "stdio"

    def __init__(
        self,
        command: str,
        args: list[str] | None = None,
        *,
        env: Mapping[str, str] | None = None,
        cwd: str | None = None,
        on_log: LogSink | None = None,
        popen: Callable[..., Any] = subprocess.Popen,
    ) -> None:
        if not command or not command.strip():
            raise ValueError("stdio transport needs a command")
        self.command = command.strip()
        self.args = [str(a) for a in (args or [])]
        self._env = dict(env or {})
        self._cwd = cwd
        self._on_log = on_log or (lambda _stream, _line: None)
        self._popen = popen
        self._proc: Any = None
        self._pending: dict[Any, _Waiter] = {}
        self._pending_lock = threading.Lock()
        self._write_lock = threading.Lock()
        self._threads: list[threading.Thread] = []
        self._closed = False

    # -- lifecycle -----------------------------------------------------
    def start(self) -> None:
        resolved = shutil.which(self.command) or self.command
        merged = {**os.environ, **self._env}
        try:
            self._proc = self._popen(
                [resolved, *self.args],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                env=merged,
                cwd=self._cwd,
            )
        except (OSError, ValueError) as exc:
            raise McpError(f"could not launch '{self.command}': {exc}", kind="transport") from exc
        self._on_log("system", f"started pid={self._proc.pid}: {self.command} {' '.join(self.args)}".strip())
        out = threading.Thread(target=self._read_stdout, name="mcp-stdout", daemon=True)
        err = threading.Thread(target=self._read_stderr, name="mcp-stderr", daemon=True)
        self._threads = [out, err]
        out.start()
        err.start()

    def alive(self) -> bool:
        return self._proc is not None and self._proc.poll() is None

    @property
    def pid(self) -> int | None:
        return None if self._proc is None else int(self._proc.pid)

    def close(self) -> None:
        if self._closed or self._proc is None:
            self._closed = True
            return
        self._closed = True
        proc = self._proc
        try:
            if proc.stdin and not proc.stdin.closed:
                proc.stdin.close()
        except OSError:
            pass
        try:
            proc.wait(timeout=_CLOSE_GRACE_SECONDS)
        except subprocess.TimeoutExpired:
            _kill_tree(proc)
        self._fail_pending("server stopped")
        for thread in self._threads:
            thread.join(timeout=1.0)
        self._on_log("system", f"stopped (exit={proc.poll()})")

    # -- JSON-RPC ------------------------------------------------------
    def request(self, message: dict[str, Any], timeout: float) -> dict[str, Any]:
        if not self.alive():
            raise McpError("server process is not running", kind="transport")
        req_id = message.get("id")
        waiter = _Waiter()
        with self._pending_lock:
            self._pending[req_id] = waiter
        try:
            self._write(message)
            if not waiter.event.wait(timeout):
                raise McpError(f"no response to '{message.get('method')}' within {timeout:g}s", kind="timeout")
        finally:
            with self._pending_lock:
                self._pending.pop(req_id, None)
        if waiter.message is None:
            raise McpError("server exited before responding", kind="transport")
        return waiter.message

    def notify(self, message: dict[str, Any]) -> None:
        self._write(message)

    # -- internals -----------------------------------------------------
    def _write(self, message: dict[str, Any]) -> None:
        if self._proc is None or self._proc.stdin is None:
            raise McpError("server stdin is not available", kind="transport")
        data = (json.dumps(message, separators=(",", ":"), ensure_ascii=False) + "\n").encode("utf-8")
        with self._write_lock:
            try:
                self._proc.stdin.write(data)
                self._proc.stdin.flush()
            except (OSError, ValueError) as exc:
                raise McpError(f"write to server failed: {exc}", kind="transport") from exc
        self._on_log("out", data.decode("utf-8", errors="replace").rstrip())

    def _fail_pending(self, reason: str) -> None:
        with self._pending_lock:
            waiters = list(self._pending.values())
        for waiter in waiters:
            waiter.message = None
            waiter.event.set()
        if reason:
            self._on_log("system", reason)

    def _read_stdout(self) -> None:
        assert self._proc is not None
        stream = self._proc.stdout
        try:
            for raw in iter(stream.readline, b""):
                if len(raw) > _MAX_LINE_BYTES:
                    self._on_log("error", "dropped oversized server line")
                    continue
                line = raw.decode("utf-8", errors="replace").strip()
                if not line:
                    continue
                try:
                    msg = json.loads(line)
                except json.JSONDecodeError:
                    self._on_log("stdout", line)
                    continue
                self._on_log("in", line)
                if is_response(msg):
                    with self._pending_lock:
                        waiter = self._pending.get(msg.get("id"))
                    if waiter is not None:
                        waiter.message = msg
                        waiter.event.set()
                elif is_server_request(msg):
                    # Sampling, roots and similar server-initiated calls are not supported.
                    try:
                        self._write(error_reply(msg["id"], METHOD_NOT_FOUND, "method not supported by showMe"))
                    except McpError:
                        pass
        except (OSError, ValueError):
            pass
        finally:
            self._fail_pending("")
            self._on_log("system", f"stdout closed (exit={self._proc.poll()})")

    def _read_stderr(self) -> None:
        assert self._proc is not None
        stream = self._proc.stderr
        try:
            for raw in iter(stream.readline, b""):
                line = raw.decode("utf-8", errors="replace").rstrip()
                if line:
                    self._on_log("stderr", line[:2000])
        except (OSError, ValueError):
            pass


def _parse_sse(raw: bytes) -> list[Any]:
    events: list[Any] = []
    data_lines: list[str] = []
    for line in raw.decode("utf-8", errors="replace").splitlines():
        if line == "":
            if data_lines:
                try:
                    events.append(json.loads("\n".join(data_lines)))
                except json.JSONDecodeError:
                    pass
                data_lines = []
        elif line.startswith("data:"):
            data_lines.append(line[5:].lstrip())
    if data_lines:
        try:
            events.append(json.loads("\n".join(data_lines)))
        except json.JSONDecodeError:
            pass
    return events


def _default_opener(
    method: str,
    url: str,
    headers: dict[str, str],
    body: bytes | None,
    timeout: float,
) -> tuple[int, dict[str, str], bytes]:
    req = urllib.request.Request(url, data=body, headers=headers, method=method)  # noqa: S310 - scheme checked
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:  # noqa: S310
            return resp.status, {k.lower(): v for k, v in resp.headers.items()}, resp.read(_MAX_HTTP_BODY)
    except urllib.error.HTTPError as exc:
        return exc.code, {k.lower(): v for k, v in exc.headers.items()}, exc.read(_MAX_HTTP_BODY)
    except (urllib.error.URLError, OSError, ValueError) as exc:
        reason = getattr(exc, "reason", exc)
        raise McpError(f"connection failed: {reason}", kind="transport") from exc


class HttpTransport:
    """Streamable HTTP transport (MCP 2025-03-26 shape).

    Each request is a POST. The server answers with ``application/json`` or
    ``text/event-stream``; for SSE the first event carrying the matching id
    is the response. ``Mcp-Session-Id`` from the initialize reply is echoed
    on later calls, and the session is closed with DELETE on ``close``.
    """

    kind = "http"

    def __init__(
        self,
        url: str,
        headers: Mapping[str, str] | None = None,
        *,
        opener: Opener | None = None,
        on_log: LogSink | None = None,
    ) -> None:
        parts = urlsplit(str(url or "").strip())
        if parts.scheme not in ("http", "https") or not parts.netloc:
            raise ValueError("remote MCP URL must be an absolute http or https URL")
        self.url = str(url).strip()
        self.headers = dict(headers or {})
        self.session_id: str | None = None
        self.protocol_version: str | None = None
        self._opener: Opener = opener or _default_opener
        self._on_log = on_log or (lambda _stream, _line: None)

    def start(self) -> None:
        self._on_log("system", f"remote endpoint {self.url}")

    def alive(self) -> bool:
        return True

    @property
    def pid(self) -> None:
        return None

    def _headers(self) -> dict[str, str]:
        headers = {
            **self.headers,
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
        }
        if self.session_id:
            headers["Mcp-Session-Id"] = self.session_id
        if self.protocol_version:
            headers["MCP-Protocol-Version"] = self.protocol_version
        return headers

    def _post(self, message: dict[str, Any], timeout: float) -> tuple[int, dict[str, str], bytes]:
        body = json.dumps(message, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        status, headers, raw = self._opener("POST", self.url, self._headers(), body, timeout)
        session = headers.get("mcp-session-id")
        if session:
            self.session_id = session
        self._on_log("out", str(message.get("method") or "response"))
        return status, headers, raw

    def request(self, message: dict[str, Any], timeout: float) -> dict[str, Any]:
        status, headers, raw = self._post(message, timeout)
        if status >= 400:
            snippet = raw[:200].decode("utf-8", errors="replace")
            raise McpError(f"HTTP {status} from MCP endpoint: {snippet}", kind="http", code=status)
        content_type = headers.get("content-type", "").lower()
        candidates: list[Any]
        if "text/event-stream" in content_type:
            candidates = _parse_sse(raw)
        else:
            try:
                parsed = json.loads(raw.decode("utf-8", errors="replace") or "null")
            except json.JSONDecodeError as exc:
                raise McpError("MCP endpoint returned invalid JSON", kind="protocol") from exc
            candidates = parsed if isinstance(parsed, list) else [parsed]
        for item in candidates:
            if is_response(item) and item.get("id") == message.get("id"):
                self._on_log("in", str(message.get("method") or "response"))
                return item
        raise McpError("MCP endpoint returned no response for the request", kind="protocol")

    def notify(self, message: dict[str, Any]) -> None:
        status, _headers, raw = self._post(message, timeout=30.0)
        if status >= 400:
            snippet = raw[:200].decode("utf-8", errors="replace")
            raise McpError(f"HTTP {status} from MCP endpoint: {snippet}", kind="http", code=status)

    def close(self) -> None:
        if not self.session_id:
            return
        try:
            self._opener("DELETE", self.url, self._headers(), None, 10.0)
        except McpError:
            pass
        self.session_id = None
        self._on_log("system", "session closed")


__all__ = ["HttpTransport", "StdioTransport"]
