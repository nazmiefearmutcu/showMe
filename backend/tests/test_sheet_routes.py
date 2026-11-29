"""SHEET routes: workspace autosave, XLSX import/export, body limits (no network)."""
from __future__ import annotations

import base64
import io
import secrets
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from openpyxl import Workbook

from showme.server import build_app


@pytest.fixture
def client(monkeypatch, tmp_path: Path):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.setenv("SHOWME_AUTH_TOKEN", "test-token")
    monkeypatch.setenv("SHOWME_CREDENTIAL_BACKEND", "memory")
    import showme.bots.lifespan as lifespan

    lifespan._RUNNER = None
    app = build_app(engine_root=None)
    return TestClient(app, headers={"X-ShowMe-Token": "test-token"})


def _xlsx_b64(rows) -> str:
    wb = Workbook()
    for row in rows:
        wb.active.append(row)
    buf = io.BytesIO()
    wb.save(buf)
    return base64.b64encode(buf.getvalue()).decode("ascii")


def test_workspace_starts_empty_then_round_trips(client):
    r = client.get("/api/sheet/workspace")
    assert r.status_code == 200
    assert r.json() == {"workspace": None}

    doc = {"version": 1, "sheets": [{"name": "Sheet1", "cells": [[0, 0, "=1+1"]]}]}
    r = client.put("/api/sheet/workspace", json={"workspace": doc})
    assert r.status_code == 200
    body = r.json()
    assert body["ok"] is True and body["sheet_count"] == 1 and body["saved_at"]

    r = client.get("/api/sheet/workspace")
    ws = r.json()["workspace"]
    assert ws["sheets"] == doc["sheets"]
    assert ws["saved_at"] == body["saved_at"]


def test_workspace_put_rejects_missing_object_and_bad_shape(client):
    r = client.put("/api/sheet/workspace", json={"nope": 1})
    assert r.status_code == 400
    r = client.put("/api/sheet/workspace", json={"workspace": {"version": 9, "sheets": []}})
    assert r.status_code == 400
    assert "version 1" in r.json()["detail"]


def test_corrupt_workspace_get_is_conflict_not_crash(client, tmp_path: Path):
    path = tmp_path / "state" / "sheet" / "workspace.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("{broken", encoding="utf-8")
    r = client.get("/api/sheet/workspace")
    assert r.status_code == 409


def test_xlsx_import_accepts_a_body_above_the_generic_limit(client):
    # ~300 KB of data: above the generic 256 KB body cap, so the SHEET exception must apply.
    # Random hex does not compress, so the base64 body really is above 256 KB.
    rows = [[secrets.token_hex(40), i] for i in range(6000)]
    encoded = _xlsx_b64(rows)
    assert len(encoded) > 262_144
    r = client.post("/api/sheet/xlsx/import", json={"data_base64": encoded})
    assert r.status_code == 200, r.text
    sheet = r.json()["sheets"][0]
    assert len(sheet["rows"]) == 6000
    assert sheet["truncated"] is False


def test_xlsx_import_rejects_non_xlsx(client):
    data = base64.b64encode(b"a,b\n1,2\n").decode("ascii")
    r = client.post("/api/sheet/xlsx/import", json={"data_base64": data})
    assert r.status_code == 422
    assert "not an XLSX" in r.json()["detail"]


def test_xlsx_import_requires_data(client):
    r = client.post("/api/sheet/xlsx/import", json={})
    assert r.status_code == 400


def test_xlsx_export_then_import_round_trip(client):
    sheets = [{"name": "Pos", "rows": [["Sym", "Qty"], ["AAA", 3], [{"formula": "=B2*2"}]]}]
    r = client.post("/api/sheet/xlsx/export", json={"sheets": sheets})
    assert r.status_code == 200
    body = r.json()
    assert body["filename_hint"] == "workbook.xlsx"
    assert body["bytes"] > 0
    raw = base64.b64decode(body["data_base64"])
    r = client.post("/api/sheet/xlsx/import", json={"data_base64": body["data_base64"]})
    assert r.status_code == 200
    assert r.json()["sheets"][0]["rows"][1] == ["AAA", 3]
    assert raw.startswith(b"PK")


def test_xlsx_export_rejects_empty_workbook(client):
    r = client.post("/api/sheet/xlsx/export", json={"sheets": []})
    assert r.status_code == 422


def test_xlsx_export_accepts_a_workbook_larger_than_the_generic_body_limit(client):
    # The generic request cap is 256 KB; a 5,000-row export is well above it and must still work.
    rows = [[f"row {i} label text", i * 1.5, f"note {i} " * 4] for i in range(5000)]
    body = {"sheets": [{"name": "Big", "rows": rows}]}
    raw = __import__("json").dumps(body)
    assert len(raw.encode("utf-8")) > 262_144
    r = client.post("/api/sheet/xlsx/export", json=body)
    assert r.status_code == 200
    assert r.json()["bytes"] > 0
