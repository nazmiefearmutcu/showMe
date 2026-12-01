"""RPT Report Builder: registration, document store round trip and id safety.

The class must be reachable through the registry (a bare class passed unit tests
while /api/fn/RPT answered "unknown function" in live QA). Every test writes to a
temporary reports folder; nothing touches the real app data directory or the network.
"""

from __future__ import annotations

import asyncio
import json

import pytest

from showme.engine.core.base_function import FunctionRegistry
from showme.engine.functions.misc import rpt as rpt_mod
from showme.manifest import REGISTRY, load_seeds


@pytest.fixture()
def reports_dir(tmp_path, monkeypatch):
    folder = tmp_path / "reports"
    monkeypatch.setattr(rpt_mod, "_reports_dir", lambda: folder)
    return folder


def _run(**params):
    handler = rpt_mod.RPTFunction()
    return asyncio.run(handler.execute(None, **params)).data


def _doc(title: str = "Doc") -> dict:
    return {
        "schema": 1,
        "title": title,
        "theme": "paper",
        "blocks": [{"id": "b1", "type": "heading", "level": 1, "text": title}],
    }


def test_rpt_is_registered_and_described():
    import showme.engine.functions.misc.rpt  # noqa: F401

    assert FunctionRegistry.get("RPT") is not None
    assert "RPT" in FunctionRegistry.codes()
    assert rpt_mod.RPTFunction.description


def test_rpt_seed_loads_and_declares_only_read_inputs():
    load_seeds()
    names = {spec.name for spec in REGISTRY.get("RPT").inputs}
    assert names == {"action", "id", "title", "document"}


def test_save_then_list_then_load_roundtrip(reports_dir):
    saved = _run(action="save", id="quarterly-review", title="Quarterly review", document=_doc("Q"))
    assert saved["status"] == "ok"
    assert saved["report"]["id"] == "quarterly-review"
    assert saved["report"]["blocks"] == 1

    listed = _run(action="list")
    assert listed["count"] == 1
    assert listed["reports"][0]["title"] == "Quarterly review"

    loaded = _run(action="load", id="quarterly-review")
    assert loaded["status"] == "ok"
    assert loaded["report"]["document"] == _doc("Q")
    assert loaded["report"]["saved_at"]


def test_save_without_id_derives_slug_from_title(reports_dir):
    saved = _run(action="save", title="Macro Note: Q3", document=_doc())
    assert saved["report"]["id"].startswith("macro-note-q3-")


def test_save_replaces_existing_id(reports_dir):
    _run(action="save", id="same", title="First", document=_doc("First"))
    _run(action="save", id="same", title="Second", document=_doc("Second"))
    assert _run(action="list")["count"] == 1
    assert _run(action="load", id="same")["report"]["title"] == "Second"


def test_save_rejects_document_without_blocks(reports_dir):
    out = _run(action="save", id="bad", title="x", document={"title": "x"})
    assert out["status"] == "input_error"
    assert not reports_dir.exists() or not any(reports_dir.iterdir())


def test_save_accepts_document_sent_as_json_text(reports_dir):
    out = _run(action="save", id="as-text", title="T", document=json.dumps(_doc("T")))
    assert out["status"] == "ok"


def test_path_traversal_ids_are_refused(reports_dir):
    assert _run(action="load", id="../secrets")["status"] == "input_error"
    assert _run(action="delete", id="..\\x")["status"] == "input_error"
    out = _run(action="save", id="a/b", title="x", document=_doc())
    assert out["status"] == "input_error"


def test_delete_removes_file_and_reports_empty_when_missing(reports_dir):
    _run(action="save", id="gone", title="G", document=_doc())
    assert _run(action="delete", id="gone")["deleted"] is True
    assert _run(action="delete", id="gone")["status"] == "empty"
    assert _run(action="load", id="gone")["status"] == "empty"


def test_oversize_document_is_refused_not_truncated(reports_dir, monkeypatch):
    monkeypatch.setattr(rpt_mod, "MAX_DOCUMENT_BYTES", 200)
    out = _run(action="save", id="big", title="B", document=_doc("x" * 500))
    assert out["status"] == "input_error"
    assert "larger than" in out["reason"]
    assert _run(action="list")["count"] == 0


def test_unreadable_files_are_skipped_and_counted(reports_dir):
    _run(action="save", id="ok-one", title="Fine", document=_doc())
    (reports_dir / "broken.json").write_text("{not json", encoding="utf-8")
    listed = _run(action="list")
    assert listed["count"] == 1
    assert listed["skipped"] == 1


def test_unknown_action_is_an_input_error(reports_dir):
    assert _run(action="explode")["status"] == "input_error"


def test_damaged_saved_file_loads_as_error_not_exception(reports_dir):
    reports_dir.mkdir(parents=True)
    (reports_dir / "damaged.json").write_text("{not json", encoding="utf-8")
    (reports_dir / "no-doc.json").write_text(
        json.dumps({"id": "no-doc", "title": "x", "saved_at": None}), encoding="utf-8"
    )
    broken = _run(action="load", id="damaged")
    assert broken["status"] == "error"
    assert "unreadable" in broken["reason"]
    missing_key = _run(action="load", id="no-doc")
    assert missing_key["status"] == "error"


def test_save_writes_no_temp_file_left_behind(reports_dir):
    _run(action="save", id="clean", title="C", document=_doc())
    assert sorted(p.name for p in reports_dir.iterdir()) == ["clean.json"]
