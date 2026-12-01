"""Child-process runner for BQUANT notebook cells.

``showme.engine.notebook.kernel`` launches this file with the backend
interpreter. It reads one JSON request per line on stdin and writes one JSON
reply per line to a private duplicate of the original stdout, so anything a
cell prints can never corrupt the protocol. The cell namespace persists until
the process exits; the parent kills the process to interrupt or time out a cell.
"""

from __future__ import annotations

import ast
import asyncio
import base64
import importlib.metadata
import io
import json
import os
import platform
import sys
import time
import traceback

os.environ.setdefault("MPLBACKEND", "Agg")

MAX_TEXT_CHARS = 20_000
MAX_HTML_ROWS = 200
VERSION_PACKAGES = ("numpy", "pandas", "matplotlib")


def _package_versions() -> dict[str, str | None]:
    versions: dict[str, str | None] = {}
    for name in VERSION_PACKAGES:
        try:
            versions[name] = importlib.metadata.version(name)
        except importlib.metadata.PackageNotFoundError:
            versions[name] = None
    return versions


class ShowMeHelper:
    """The ``sm`` object available in every cell.

    ``sm.fn("GP", symbol="AAPL")`` runs the same handler the /api/fn route runs
    and returns its payload dict (``data``, ``sources``, ``warnings``,
    ``fetched_at``). Missing data stays missing: nothing is filled in here.
    """

    def fn(self, code: str, **params):
        from showme.server import _execute_showme_function_on_worker  # noqa: PLC0415

        raw = asyncio.run(_execute_showme_function_on_worker(code, dict(params)))
        if hasattr(raw, "to_dict"):
            return raw.to_dict()
        return raw

    def codes(self) -> list[str]:
        from showme.engine.core.base_function import FunctionRegistry  # noqa: PLC0415
        from showme.engine.services.function_factory import _ensure_functions_registered  # noqa: PLC0415

        _ensure_functions_registered()
        return sorted(cls.code for cls in FunctionRegistry.list_all())


def _truncate(text: str) -> str:
    if len(text) <= MAX_TEXT_CHARS:
        return text
    return text[:MAX_TEXT_CHARS] + f"\n... [truncated {len(text) - MAX_TEXT_CHARS} chars]"


def _display(value) -> dict:
    pandas = sys.modules.get("pandas")
    if pandas is not None and isinstance(value, pandas.DataFrame):
        shown = value.head(MAX_HTML_ROWS)
        note = f"DataFrame: {value.shape[0]} rows x {value.shape[1]} columns"
        if value.shape[0] > MAX_HTML_ROWS:
            note += f" (first {MAX_HTML_ROWS} shown)"
        return {"type": "html", "html": shown.to_html(), "text": note}
    html_repr = getattr(value, "_repr_html_", None)
    if callable(html_repr):
        try:
            html = html_repr()
        except Exception:  # noqa: BLE001 - a broken repr must not break the cell
            html = None
        if isinstance(html, str):
            return {"type": "html", "html": html, "text": _truncate(repr(value))}
    return {"type": "text", "text": _truncate(repr(value))}


def _figures() -> list[dict]:
    plt = sys.modules.get("matplotlib.pyplot")
    if plt is None:
        return []
    images: list[dict] = []
    try:
        for number in plt.get_fignums():
            buffer = io.BytesIO()
            plt.figure(number).savefig(buffer, format="png", bbox_inches="tight")
            images.append({"type": "png", "data": base64.b64encode(buffer.getvalue()).decode("ascii")})
    finally:
        plt.close("all")
    return images


def _execute(code: str, namespace: dict, count: int) -> dict:
    stdout, stderr = io.StringIO(), io.StringIO()
    outputs: list[dict] = []
    status = "ok"
    started = time.perf_counter()
    previous_out, previous_err = sys.stdout, sys.stderr
    sys.stdout, sys.stderr = stdout, stderr
    try:
        tree = ast.parse(code, filename="<cell>", mode="exec")
        last_expression = None
        if tree.body and isinstance(tree.body[-1], ast.Expr):
            last_expression = ast.Expression(body=tree.body.pop().value)
        exec(compile(tree, "<cell>", "exec"), namespace)  # noqa: S102 - the user's own code, by design
        if last_expression is not None:
            value = eval(compile(last_expression, "<cell>", "eval"), namespace)  # noqa: S307
            if value is not None:
                namespace["_"] = value
                outputs.append(_display(value))
    except BaseException as exc:  # noqa: BLE001 - every failure is reported to the notebook
        status = "error"
        outputs.append(
            {
                "type": "error",
                "ename": type(exc).__name__,
                "evalue": _truncate(str(exc)),
                "traceback": _truncate("".join(traceback.format_exception(type(exc), exc, exc.__traceback__))),
            }
        )
    finally:
        sys.stdout, sys.stderr = previous_out, previous_err
    images = _figures()
    text_out = stdout.getvalue()
    err_out = stderr.getvalue()
    head: list[dict] = []
    if text_out:
        head.append({"type": "stdout", "text": _truncate(text_out)})
    if err_out:
        head.append({"type": "stderr", "text": _truncate(err_out)})
    return {
        "op": "result",
        "status": status,
        "outputs": head + outputs + images,
        "execution_count": count,
        "duration_ms": round((time.perf_counter() - started) * 1000.0, 3),
    }


def _send(channel, message: dict) -> None:
    channel.write(json.dumps(message, ensure_ascii=True) + "\n")
    channel.flush()


def main() -> None:
    channel = os.fdopen(os.dup(1), "w", encoding="utf-8", buffering=1)
    os.dup2(2, 1)  # native code that writes to fd 1 now lands on stderr, never on the protocol
    namespace: dict = {"__name__": "__showme_notebook__"}
    namespace["sm"] = ShowMeHelper()
    _send(
        channel,
        {
            "op": "ready",
            "python": platform.python_version(),
            "pid": os.getpid(),
            "packages": _package_versions(),
        },
    )
    count = 0
    while True:
        line = sys.stdin.readline()
        if not line:
            break
        try:
            request = json.loads(line)
        except ValueError:
            continue
        if request.get("op") == "exit":
            break
        if request.get("op") != "exec":
            continue
        count += 1
        reply = _execute(str(request.get("code", "")), namespace, count)
        reply["id"] = request.get("id")
        _send(channel, reply)


if __name__ == "__main__":
    main()
