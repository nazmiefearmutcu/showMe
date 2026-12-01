"""CONX (Data Connectors): registration, catalogue, probes and runs (network mocked),
mapping, saved datasets, Python environment and the stream inspector."""

from __future__ import annotations

import asyncio
import json

import httpx
import pytest

from showme.engine.core.base_data_source import BaseDataSource, DataRequest
from showme.engine.core.base_function import FunctionRegistry
from showme.engine.data_sources import connector_catalog as cc
from showme.engine.data_sources import connector_datasets as ds
from showme.engine.data_sources import connector_state as cs
from showme.engine.functions.misc.conx import ACTIONS, CONXFunction


@pytest.fixture(autouse=True)
def _isolated_state(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    monkeypatch.delenv("FRED_API_KEY", raising=False)
    # Keep the OS vault out of the tests: keys come from the environment only.
    import showme.secret_store as secret_store

    monkeypatch.setattr(secret_store, "_keychain_value", lambda *_a, **_k: None)
    cs.reset()
    cs.set_hub_probe(None)
    yield
    cs.reset()
    cs.set_hub_probe(None)


def _run(coro):
    return asyncio.run(coro)


def _client(handler):
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


def _execute(**params):
    return _run(CONXFunction().execute(**params))


# --------------------------------------------------------------- registration


def test_conx_is_registered_under_its_code():
    assert FunctionRegistry.get("CONX") is not None
    assert FunctionRegistry.get("CONX") is CONXFunction


def test_unknown_action_is_an_input_error():
    result = _execute(action="not_an_action")
    assert result.data["status"] == "input_error"
    assert result.data["rows"] == []
    assert set(ACTIONS) >= {"catalogue", "test", "run", "map_preview", "stream_topics"}


def test_manifest_action_options_match_the_handler_actions():
    # The manifest select lists what the handler accepts; a drift would show a dead option.
    from showme.manifest.seeds.conx_seed import conx

    action_input = next(i for i in conx.inputs if i.name == "action")
    assert set(action_input.options) == set(ACTIONS)


# --------------------------------------------------------------- catalogue


def test_catalogue_groups_connectors_with_honest_status_fields():
    result = _execute(action="catalogue")
    data = result.data
    assert data["status"] == "ok"
    assert data["counts"]["total"] == len(data["rows"]) > 0
    allowed = {"ready", "error", "no_key", "not_observed"}
    for row in data["rows"]:
        assert row["status"] in allowed
        assert row["id"].count("/") >= 1
        assert row["category"]
    assert data["counts"]["probe"] >= 1
    assert result.metadata["live"] is False


def test_catalogue_reports_missing_key_as_no_key_not_zero():
    data = cc.catalogue()
    fred = [r for g in data["groups"] for r in g["connectors"] if r["id"] == "macro/fred"]
    assert fred, "macro/fred must be in the catalogue"
    assert fred[0]["key_required"] is True
    assert fred[0]["key_present"] is False
    assert fred[0]["status"] == "no_key"
    assert fred[0]["rate_limit"] is None or isinstance(fred[0]["rate_limit"], str)


def test_catalogue_status_becomes_ready_only_after_a_success(monkeypatch):
    before = {r["id"]: r for g in cc.catalogue()["groups"] for r in g["connectors"]}
    assert before["crypto/coingecko"]["status"] == "not_observed"
    cs.record_success("coingecko")
    after = {r["id"]: r for g in cc.catalogue()["groups"] for r in g["connectors"]}
    assert after["crypto/coingecko"]["status"] == "ready"
    assert after["crypto/coingecko"]["last_success_at"]


# --------------------------------------------------------------- ledger


def test_ledger_records_last_error_redacted_and_clears_on_success():
    cs.record_failure("demo_conn", "GET https://x.test/?api_key=SECRETVALUE123 failed")
    error = cs.last_error("demo_conn")
    assert error is not None
    assert "SECRETVALUE123" not in error["message"]
    cs.record_success("demo_conn")
    assert cs.last_error("demo_conn") is None
    assert cs.last_success("demo_conn")


class _UnitSource(BaseDataSource):
    name = "conx_unit_source"
    supported_kinds = ()

    async def fetch(self, request: DataRequest):  # pragma: no cover - not called
        return None


def test_base_data_source_hooks_feed_the_ledger():
    src = _UnitSource()
    src._record_failure(RuntimeError("down"))
    assert cs.last_error("conx_unit_source")["message"] == "down"
    src._record_success()
    assert cs.last_error("conx_unit_source") is None
    assert cs.last_success("conx_unit_source")


# --------------------------------------------------------------- test action


def test_test_without_probe_makes_no_request():
    out = _run(cc.test_connector("providers/binance"))
    assert out["status"] == "no_probe"


def test_test_reachable_probe_reports_ok_and_records_success():
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(str(request.url))
        return httpx.Response(200, text="pong")

    out = _run(cc.test_connector("crypto/coingecko", client=_client(handler)))
    assert out["status"] == "ok"
    assert out["http_status"] == 200
    assert seen == ["https://api.coingecko.com/api/v3/ping"]
    assert cs.last_success("coingecko")


def test_test_missing_key_names_the_variable_and_sends_nothing(monkeypatch):
    called = []

    def handler(request: httpx.Request) -> httpx.Response:  # pragma: no cover - must not run
        called.append(request)
        return httpx.Response(200)

    out = _run(cc.test_connector("macro/fred", client=_client(handler)))
    assert out["status"] == "key_missing"
    assert out["key_env"] == "FRED_API_KEY"
    assert "FRED_API_KEY" in out["reason"]
    assert called == []


def test_test_provider_error_is_provider_unavailable():
    out = _run(cc.test_connector("crypto/coingecko", client=_client(lambda r: httpx.Response(503))))
    assert out["status"] == "provider_unavailable"
    assert out["http_status"] == 503
    assert cs.last_error("coingecko")


# --------------------------------------------------------------- run action


def test_run_returns_rows_preview_count_and_columns():
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.url.params["query"] == "btc"
        body = {"articles": [{"title": "A", "url": "https://a.test"}, {"title": "B", "url": "https://b.test"}]}
        return httpx.Response(200, json=body)

    out = _run(cc.run_endpoint("news/gdelt", "artlist", {"query": "btc"}, client=_client(handler)))
    assert out["status"] == "ok"
    assert out["count"] == 2
    assert out["columns"] == ["title", "url"]
    assert out["rows"][0] == {"title": "A", "url": "https://a.test"}
    assert out["params"]["query"] == "btc"


def test_run_action_accepts_json_string_params_and_raw_text(monkeypatch):
    monkeypatch.setattr(cc, "_owned_client", lambda client: (_client(lambda r: httpx.Response(
        200, json={"articles": [{"title": "Z"}]})), True))
    result = _execute(action="run", connector_id="news/gdelt", endpoint="artlist",
                      params='{"query": "eth"}', raw=True)
    assert result.data["status"] == "ok"
    assert result.data["raw_json"].startswith("{")


def test_run_rejects_unknown_parameter_and_endpoint():
    bad_param = _run(cc.run_endpoint("news/gdelt", "artlist", {"nope": "1"}, client=_client(lambda r: None)))
    assert bad_param["status"] == "input_error"
    assert "nope" in bad_param["reason"]
    bad_endpoint = _run(cc.run_endpoint("news/gdelt", "missing", None, client=_client(lambda r: None)))
    assert bad_endpoint["status"] == "input_error"
    assert "artlist" in bad_endpoint["endpoints"]


def test_run_keyed_endpoint_without_key_does_not_call_provider():
    called = []
    out = _run(cc.run_endpoint("macro/fred", "series_observations", None,
                               client=_client(lambda r: called.append(r) or httpx.Response(200))))
    assert out["status"] == "key_missing"
    assert called == []


def test_run_transport_error_message_never_contains_the_key(monkeypatch):
    monkeypatch.setenv("FRED_API_KEY", "SECRETKEY987654")

    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError(f"cannot reach {request.url}")

    out = _run(cc.run_endpoint("macro/fred", "series_observations", None, client=_client(handler)))
    assert out["status"] == "provider_unavailable"
    assert "SECRETKEY987654" not in json.dumps(out)


def test_run_shape_error_when_rows_path_missing():
    out = _run(cc.run_endpoint("news/gdelt", "artlist", None,
                               client=_client(lambda r: httpx.Response(200, json={"other": []}))))
    assert out["status"] == "shape_error"
    assert out["count"] == 0
    assert "articles" in out["reason"]


def test_run_provider_http_error_is_provider_unavailable():
    out = _run(cc.run_endpoint("news/gdelt", "artlist", None,
                               client=_client(lambda r: httpx.Response(500))))
    assert out["status"] == "provider_unavailable"
    assert "HTTP 500" in out["reason"]


# --------------------------------------------------------------- rows and mapping


def test_extract_rows_paths():
    payload = {"a": {"items": [{"x": 1}, {"x": 2}]}, "m": {"k1": {"v": 1}, "k2": {"v": 2}}}
    assert [r["x"] for r in cc.extract_rows(payload, "a.items")] == [1, 2]
    assert len(cc.extract_rows(payload["m"], "*")) == 2
    assert cc.extract_rows({"v": 3}, "") == [{"v": 3}]
    with pytest.raises(KeyError):
        cc.extract_rows(payload, "a.nope")


def test_inspect_finds_row_lists_in_a_json_sample():
    sample = json.dumps({"meta": {"total": 2}, "data": [{"sym": "A", "px": 1}, {"sym": "B", "px": 2}]})
    result = _execute(action="inspect", payload_text=sample)
    paths = [c["path"] for c in result.data["candidates"]]
    assert "data" in paths
    data_c = next(c for c in result.data["candidates"] if c["path"] == "data")
    assert data_c["count"] == 2
    assert data_c["keys"] == ["sym", "px"]


def test_map_preview_coerces_numbers_and_counts_failures_without_zeros():
    csv_text = "symbol,price,when\nAAA,\"1,234.5\",2026-01-02\nBBB,not-a-number,\nCCC,7,2026-01-03\n"
    mapping = [
        {"column": "Symbol", "path": "symbol", "type": "text"},
        {"column": "Price", "path": "price", "type": "number"},
        {"column": "When", "path": "when", "type": "date"},
    ]
    result = _execute(action="map_preview", payload_text=csv_text, rows_path="", mapping=mapping)
    data = result.data
    assert data["status"] == "ok"
    assert data["row_count"] == 3
    assert data["rows"][0] == {"Symbol": "AAA", "Price": 1234.5, "When": "2026-01-02"}
    assert data["rows"][1]["Price"] is None  # failed coercion is a gap, not zero
    assert data["rows"][1]["When"] is None  # empty date is a gap
    assert data["stats"]["Price"] == {"filled": 2, "missing": 0, "coerce_failed": 1}
    assert data["stats"]["When"]["missing"] == 1


def test_map_preview_without_mapping_lists_fields():
    sample = json.dumps([{"a": 1, "nested": {"b": "x"}}])
    result = _execute(action="map_preview", payload_text=sample, rows_path="", mapping=None)
    assert result.data["status"] == "needs_mapping"
    paths = [f["path"] for f in result.data["fields"]]
    assert "a" in paths and "nested.b" in paths


def test_map_preview_rejects_bad_type_and_bad_payload():
    bad_type = _execute(action="map_preview", payload_text="x\n1\n", mapping=[{"column": "c", "path": "x", "type": "color"}])
    assert bad_type.data["status"] == "input_error"
    bad_payload = _execute(action="map_preview", payload_text="{not json", mapping=[{"column": "c", "path": "x"}])
    assert bad_payload.data["status"] == "input_error"


def test_save_list_and_get_dataset_roundtrip(tmp_path):
    sample = "symbol,price\nAAA,10\nBBB,\n"
    mapping = [{"column": "Symbol", "path": "symbol", "type": "text"},
               {"column": "Price", "path": "price", "type": "number"}]
    saved = _execute(action="save_dataset", payload_text=sample, rows_path="", mapping=mapping,
                     dataset_name="My prices")
    assert saved.data["status"] == "saved"
    dataset_id = saved.data["dataset"]["id"]
    assert (tmp_path / "runtime" / "connectors" / "datasets" / f"{dataset_id}.json").is_file()

    listed = _execute(action="list_datasets")
    assert [d["id"] for d in listed.data["datasets"]] == [dataset_id]

    opened = _execute(action="get_dataset", dataset_id=dataset_id)
    assert opened.data["status"] == "ok"
    assert opened.data["rows"][1] == {"Symbol": "BBB", "Price": None}
    assert opened.data["count"] == 2


def test_dataset_id_is_validated_against_path_traversal():
    assert ds.get_dataset("../../etc/passwd") is None
    assert _execute(action="get_dataset", dataset_id="../x").data["status"] == "not_found"


def test_save_requires_name_and_mapping():
    out = _execute(action="save_dataset", payload_text="a\n1\n", mapping=None, dataset_name="x")
    assert out.data["status"] == "input_error"


# --------------------------------------------------------------- environment and stream


def test_python_env_is_read_only_and_lists_versions():
    result = _execute(action="python_env")
    env = result.data["env"]
    assert env["read_only"] is True
    names = {p["name"]: p for p in env["packages"]}
    assert "httpx" in names
    assert names["httpx"]["status"] in {"installed", "not_installed"}
    if names["httpx"]["status"] == "installed":
        assert names["httpx"]["version"]


def test_stream_topics_reports_hub_not_running_without_constructing_one():
    result = _execute(action="stream_topics")
    assert result.data["status"] == "hub_not_running"
    assert result.data["channels"] == []


def test_stream_topics_maps_hub_channels():
    class _Hub:
        def stats(self):
            return {
                "generated_at": "2026-11-29T10:00:00+00:00",
                "totals": {"channel_count": 1},
                "channels": [{
                    "symbol": "btcusdt", "subscribers": 2, "status": "live", "source": "binance",
                    "last_tick_ts": 1.0, "last_tick_age_ms": 120.0, "reconnect_count": 0,
                    "error_count": 1, "dropped_tick_count": 0, "last_error": "timeout",
                }],
            }

    cs.set_hub_probe(lambda: _Hub())
    result = _execute(action="stream_topics")
    assert result.data["status"] == "ok"
    row = result.data["channels"][0]
    assert row["topic"] == "btcusdt"
    assert row["subscribers"] == 2
    assert row["last_error"] == "timeout"
    assert result.data["count"] == 1


# --------------------------------------------------------------- review fixes


def test_decimal_comma_nan_and_inf_are_gaps_not_guessed_numbers():
    csv_text = 'v\n"12,5"\nnan\ninf\n"1.234,5"\n-3.25\n'
    mapping = [{"column": "V", "path": "v", "type": "number"}]
    data = _execute(action="map_preview", payload_text=csv_text, rows_path="", mapping=mapping).data
    values = [row["V"] for row in data["rows"]]
    assert values == [None, None, None, None, -3.25]  # "12,5" must not become 125
    assert data["stats"]["V"] == {"filled": 1, "missing": 0, "coerce_failed": 4}


def test_unquoted_comma_inside_a_csv_cell_is_refused_not_truncated():
    out = _execute(action="map_preview", payload_text="v\n12,5\n", rows_path="",
                   mapping=[{"column": "V", "path": "v", "type": "number"}])
    assert out.data["status"] == "input_error"
    assert "double quotes" in out.data["reason"]


def test_json_nan_literal_is_a_coercion_failure_not_a_number():
    data = _execute(action="map_preview", payload_text='[{"v": NaN}, {"v": 2}]', rows_path="",
                    mapping=[{"column": "V", "path": "v", "type": "number"}]).data
    assert [row["V"] for row in data["rows"]] == [None, 2.0]
    assert data["stats"]["V"]["coerce_failed"] == 1


def test_impossible_calendar_dates_are_gaps():
    csv_text = "when\n2026-13-45\n2026-02-30\n2026-02-28\n"
    data = _execute(action="map_preview", payload_text=csv_text, rows_path="",
                    mapping=[{"column": "When", "path": "when", "type": "date"}]).data
    assert [row["When"] for row in data["rows"]] == [None, None, "2026-02-28"]
    assert data["stats"]["When"]["coerce_failed"] == 2


def test_object_cell_under_a_text_mapping_is_json_not_python_repr():
    data = _execute(action="map_preview", payload_text='[{"a": {"b": 1}}]', rows_path="",
                    mapping=[{"column": "A", "path": "a", "type": "text"}]).data
    assert data["rows"][0]["A"] == '{"b": 1}'


def test_boolean_parameters_are_sent_as_true_false_and_nested_values_refused():
    endpoint = {"params": {"current_weather": "true", "latitude": "52.52"}}
    merged, problem = cc._clean_params(endpoint, {"current_weather": False, "latitude": 52.5})
    assert problem is None
    assert merged == {"current_weather": "false", "latitude": "52.5"}
    merged, problem = cc._clean_params(endpoint, {"latitude": {"x": 1}})
    assert merged is None and "must be a text, number or true/false" in problem


def test_sample_longer_than_the_cap_is_refused_before_parsing():
    huge = "x" * (cc.MAX_SAMPLE_CHARS + 1)
    with pytest.raises(ValueError):
        cc.parse_sample(huge)
    assert _execute(action="inspect", payload_text=huge).data["status"] == "input_error"


def test_duplicate_mapping_columns_are_rejected_by_the_handler():
    out = _execute(action="map_preview", payload_text="a\n1\n", rows_path="",
                   mapping=[{"column": "c", "path": "a", "type": "text"},
                            {"column": "c", "path": "a", "type": "text"}])
    assert out.data["status"] == "input_error"
    assert "used twice" in out.data["reason"]


def test_csv_rows_with_extra_cells_are_refused_and_short_rows_are_gaps():
    with pytest.raises(ValueError, match="Line 2 has 3 cells"):
        cc.parse_sample("a,b\n1,2,3\n")
    assert cc.parse_sample("a,b\n1\n\n2,\n") == [{"a": "1", "b": None}, {"a": "2", "b": ""}]


def test_saved_dataset_row_count_is_the_stored_count_and_source_count_is_kept():
    rows = [{"a": i} for i in range(ds.MAX_DATASET_ROWS + 1)]
    meta = ds.save_dataset("Big", source={"kind": "pasted_sample"}, rows_path="",
                           mapping=[{"column": "A", "path": "a", "type": "number"}],
                           rows=rows, stats={})
    assert meta["row_count"] == ds.MAX_DATASET_ROWS
    assert meta["source_row_count"] == ds.MAX_DATASET_ROWS + 1
    assert meta["truncated"] is True
    stored = ds.get_dataset(meta["id"])
    assert len(stored["rows"]) == ds.MAX_DATASET_ROWS


# --------------------------------------------------------------- enable, clone, feeds


def _row(connector_id: str) -> dict:
    return next(r for g in cc.catalogue()["groups"] for r in g["connectors"] if r["id"] == connector_id)


def test_set_enabled_persists_and_is_listed_in_the_catalogue():
    assert _row("crypto/coingecko")["enabled"] is True
    out = _execute(action="set_enabled", connector_id="crypto/coingecko", enabled="false").data
    assert out["status"] == "ok" and out["enabled"] is False
    assert _row("crypto/coingecko")["enabled"] is False
    assert cc.catalogue()["counts"]["disabled"] >= 1
    _execute(action="set_enabled", connector_id="crypto/coingecko", enabled=True)
    assert _row("crypto/coingecko")["enabled"] is True


def test_disabled_connector_is_not_called_by_test_or_run():
    cc.set_enabled("crypto/coingecko", False)
    called: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:  # pragma: no cover - must not run
        called.append(str(request.url))
        return httpx.Response(200, text="pong")

    out = _run(cc.test_connector("crypto/coingecko", client=_client(handler)))
    assert out["status"] == "disabled"
    run = _run(cc.run_endpoint("crypto/coingecko", "simple_price", None, client=_client(handler)))
    assert run["status"] == "disabled"
    assert called == []


def test_set_enabled_rejects_unknown_connector_and_unclear_flag():
    assert _execute(action="set_enabled", connector_id="nope/nothing", enabled=True).data["status"] == "not_found"
    assert _execute(action="set_enabled", connector_id="crypto/coingecko", enabled="maybe").data["status"] == "input_error"
    assert _execute(action="set_enabled", connector_id="", enabled=True).data["status"] == "input_error"


def test_clone_copies_the_probe_under_a_new_custom_id_and_is_testable():
    out = _execute(action="clone", connector_id="crypto/coingecko", label="BTC mirror").data
    assert out["status"] == "ok"
    assert out["connector_id"] == "custom/btc-mirror"
    clone = _row("custom/btc-mirror")
    assert clone["category"] == "providers" and clone["source_group"] == "custom"
    assert clone["origin"] == "clones"
    assert clone["clone_of"] == "crypto/coingecko"
    assert clone["probe"] is True
    assert clone["endpoints"][0]["id"] == "simple_price"
    assert clone["key_required"] is False
    seen: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(str(request.url))
        return httpx.Response(200, text="pong")

    tested = _run(cc.test_connector("custom/btc-mirror", client=_client(handler)))
    assert tested["status"] == "ok"
    assert seen == ["https://api.coingecko.com/api/v3/ping"]


def test_clone_without_a_label_gets_a_copy_name_and_unique_suffixes():
    first = _execute(action="clone", connector_id="crypto/coingecko").data
    second = _execute(action="clone", connector_id="crypto/coingecko").data
    assert first["connector_id"] == "custom/coingecko-copy"
    assert second["connector_id"] == "custom/coingecko-copy-2"


def test_clone_refuses_a_connector_without_a_free_probe():
    assert _row("providers/binance")["probe"] is False
    out = _execute(action="clone", connector_id="providers/binance").data
    assert out["status"] == "no_probe"
    assert not any(r["origin"] == "clones" for g in cc.catalogue()["groups"] for r in g["connectors"])


def test_clone_never_takes_the_name_of_an_existing_adapter():
    out = _execute(action="clone", connector_id="crypto/coingecko", label="coingecko").data
    assert out["connector_id"] != "crypto/coingecko"
    assert out["name"] != "coingecko"


def test_catalogue_state_file_is_under_the_app_home_and_corrupt_file_means_defaults(tmp_path):
    cc.set_enabled("crypto/coingecko", False)
    state_file = cc._state_path()
    assert str(state_file).startswith(str(tmp_path))
    state_file.write_text("{ not json", encoding="utf-8")
    assert _row("crypto/coingecko")["enabled"] is True


def test_feed_fetch_reads_a_local_csv_as_reference_data(tmp_path):
    feed = tmp_path / "prices.csv"
    feed.write_text("symbol,close\nAAA,1.5\nBBB,\n", encoding="utf-8")
    out = _execute(action="feed_fetch", source=str(feed)).data
    assert out["status"] == "ok"
    assert out["kind"] == "file"
    assert out["data_mode"] == "reference"
    assert out["columns"] == ["symbol", "close"]
    assert out["rows"][1]["close"] is None
    assert out["count"] == 2


def test_feed_fetch_refuses_other_file_types_and_missing_paths(tmp_path):
    exe = tmp_path / "tool.exe"
    exe.write_text("x", encoding="utf-8")
    refused = _execute(action="feed_fetch", source=str(exe)).data
    assert refused["status"] == "input_error"
    missing = _execute(action="feed_fetch", source=str(tmp_path / "absent.csv")).data
    assert missing["status"] == "input_error" and missing["rows"] == []
    assert _execute(action="feed_fetch", source="").data["status"] == "input_error"


def test_feed_fetch_url_is_live_and_a_failed_url_names_the_status(monkeypatch):
    from showme.engine.data_sources.feeds import csv_feed_adapter as feed

    # No DNS in tests: the feed host resolves to a public documentation address.
    monkeypatch.setattr(feed, "resolve_host", lambda host: ["93.184.216.34"])

    def ok(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text="a,b\n1,2\n")

    got = _run(feed.load_feed("https://feeds.example.test/data.csv", client=_client(ok)))
    assert got["status"] == "ok" and got["data_mode"] == "live" and got["row_count"] == 1

    def down(request: httpx.Request) -> httpx.Response:
        return httpx.Response(503, text="busy")

    bad = _run(feed.load_feed("https://feeds.example.test/data.csv", client=_client(down)))
    assert bad["status"] == "provider_unavailable"
    assert bad["rows"] == []


def test_feed_fetch_returns_every_row_as_payload_text_for_the_mapping_wizard(tmp_path):
    rows_csv = tmp_path / "many.csv"
    rows_csv.write_text("n\n" + "\n".join(str(i) for i in range(120)) + "\n", encoding="utf-8")
    out = _execute(action="feed_fetch", source=str(rows_csv)).data
    assert out["status"] == "ok"
    assert out["count"] == 120
    assert len(out["rows"]) == 50 and out["rows_truncated"] is True
    full = json.loads(out["payload_text"])
    assert len(full) == 120 and full[-1] == {"n": "119"}
