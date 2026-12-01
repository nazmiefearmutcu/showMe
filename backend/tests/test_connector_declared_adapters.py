"""Built-in probes for declared connectors. The HTTP calls go through httpx.MockTransport, the
Redis probe talks to a local socket server started in the test, and FTP is replaced by a fake
client. No test reaches the internet."""

from __future__ import annotations

import asyncio
import json
import socket
import threading
from datetime import datetime, timezone

import httpx
import pytest

from showme.engine.data_sources import connector_catalog as cc
from showme.engine.data_sources import connector_declared as dc
from showme.engine.data_sources import connector_declared_adapters as da
from showme.engine.data_sources import connector_state as cs
from showme.engine.core.base_function import FunctionRegistry


@pytest.fixture(autouse=True)
def _isolated(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOWME_HOME", str(tmp_path))
    for name in (
        "SHOWME_ELASTICSEARCH_URL", "SHOWME_COUCHDB_URL", "SHOWME_CLICKHOUSE_URL", "SHOWME_NEO4J_URL",
        "SHOWME_ARANGO_URL", "SHOWME_INFLUXDB_URL", "DROPBOX_ACCESS_TOKEN", "BOX_ACCESS_TOKEN",
        "ONEDRIVE_ACCESS_TOKEN", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_REGION",
        "AWS_DEFAULT_REGION", "SHOWME_REDIS_URL", "SHOWME_FTP_HOST", "SHOWME_FTP_USER",
        "SHOWME_FTP_PASSWORD", "SHOWME_WASABI_ENDPOINT", "SHOWME_WASABI_ACCESS_KEY_ID",
        "SHOWME_WASABI_SECRET_ACCESS_KEY",
    ):
        monkeypatch.delenv(name, raising=False)
    import showme.secret_store as secret_store

    monkeypatch.setattr(secret_store, "_keychain_value", lambda *_a, **_k: None)
    cs.reset()
    yield
    cs.reset()


def _getter(values: dict[str, str]):
    return lambda name: values.get(name, "")


def _client(handler) -> httpx.AsyncClient:
    return httpx.AsyncClient(transport=httpx.MockTransport(handler))


def _run(coro):
    return asyncio.run(coro)


# --------------------------------------------------------------------------- SigV4


def test_sigv4_matches_the_aws_documented_iam_example():
    """AWS's published Signature Version 4 example (IAM ListUsers, 2015-08-30 12:36:00 UTC)."""
    headers = da.sigv4_headers(
        "GET",
        "https://iam.amazonaws.com/?Action=ListUsers&Version=2010-05-08",
        region="us-east-1",
        service="iam",
        access_key="AKIDEXAMPLE",
        secret_key="wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
        headers={"Content-Type": "application/x-www-form-urlencoded; charset=utf-8"},
        now=datetime(2015, 8, 30, 12, 36, 0, tzinfo=timezone.utc),
    )
    assert headers["x-amz-date"] == "20150830T123600Z"
    assert headers["Authorization"].endswith(
        "Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7"
    )
    assert "SignedHeaders=content-type;host;x-amz-date" in headers["Authorization"]


def test_sigv4_s3_signs_the_payload_hash_header():
    headers = da.sigv4_headers("GET", "https://s3.example.test/", region="us-east-1", service="s3",
                               access_key="AK", secret_key="SK", sign_payload_header=True)
    assert headers["x-amz-content-sha256"] == "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    assert "x-amz-content-sha256" in headers["Authorization"].split("SignedHeaders=")[1].split(",")[0]


# --------------------------------------------------------------------------- registry


def test_every_built_in_probe_is_declared_and_every_declared_probe_is_built_in():
    built_in = set(da.ADAPTERS)
    for name in built_in:
        assert any(spec["adapter"] == name for spec in dc.DECLARED), name
    for spec in dc.DECLARED:
        if spec.get("adapter") in built_in:
            assert spec["driver"] is None, spec["name"]
            assert spec["env"], spec["name"]


def test_conx_is_still_registered_after_the_probe_change():
    # Importing the module runs the @FunctionRegistry.register decorator.
    from showme.engine.functions.misc.conx import CONXFunction

    assert CONXFunction is not None
    assert FunctionRegistry.get("CONX") is not None


def test_unknown_probe_name_is_an_input_error():
    out = _run(da.run("not_a_probe", _getter({})))
    assert out["status"] == "input_error"


def test_split_url_moves_credentials_out_and_refuses_other_schemes():
    clean, auth, bad = da.split_url("https://user%40x:p%2Fss@es.example.test:9200/base")
    assert bad is None
    assert clean == "https://es.example.test:9200/base"
    assert auth == ("user@x", "p/ss")
    assert da.split_url("ftp://example.test")[2] is not None
    assert da.split_url("https://")[2] is not None


# --------------------------------------------------------------------------- HTTP probes


def test_elasticsearch_health_is_ok_and_reports_the_cluster_status():
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["url"] = str(request.url)
        return httpx.Response(200, json={"status": "green", "number_of_nodes": 3})

    out = _run(da.run("elasticsearch", _getter({"SHOWME_ELASTICSEARCH_URL": "https://es.example.test:9200"}),
                      _client(handler)))
    assert out["status"] == "ok"
    assert seen["url"] == "https://es.example.test:9200/_cluster/health"
    assert out["detail"] == {"cluster_status": "green", "nodes": 3}
    assert out["latency_ms"] is not None


def test_elasticsearch_url_credentials_are_sent_as_basic_auth_and_never_echoed():
    def handler(request: httpx.Request) -> httpx.Response:
        assert request.headers["Authorization"].startswith("Basic ")
        assert "secretpw" not in str(request.url)
        return httpx.Response(401, json={"error": "unauthorized"})

    out = _run(da.run("elasticsearch", _getter({"SHOWME_ELASTICSEARCH_URL": "https://admin:secretpw@es.example.test"}),
                      _client(handler)))
    assert out["status"] == "provider_unavailable"
    assert "refused the credentials" in out["reason"]
    assert "secretpw" not in json.dumps(out)


def test_wrong_server_on_couchdb_port_is_reported_as_not_couchdb():
    out = _run(da.run("couchdb", _getter({"SHOWME_COUCHDB_URL": "https://couch.example.test"}),
                      _client(lambda r: httpx.Response(200, json={"hello": "world"}))))
    assert out["status"] == "provider_unavailable"
    assert "not a CouchDB" in out["reason"]


def test_couchdb_welcome_document_is_ok():
    out = _run(da.run("couchdb", _getter({"SHOWME_COUCHDB_URL": "https://couch.example.test"}),
                      _client(lambda r: httpx.Response(200, json={"couchdb": "Welcome", "version": "3.3.3"}))))
    assert out["status"] == "ok"
    assert out["detail"] == {"version": "3.3.3"}


def test_clickhouse_select_one_is_ok_and_any_other_answer_is_not():
    get = _getter({"SHOWME_CLICKHOUSE_URL": "http://ch.example.test:8123"})
    ok = _run(da.run("clickhouse", get, _client(lambda r: httpx.Response(200, text="1\n"))))
    bad = _run(da.run("clickhouse", get, _client(lambda r: httpx.Response(200, text="Code: 62"))))
    assert ok["status"] == "ok"
    assert bad["status"] == "provider_unavailable"


def test_neo4j_and_arangodb_and_influxdb_probe_their_own_documents():
    neo = _run(da.run("neo4j", _getter({"SHOWME_NEO4J_URL": "https://neo.example.test"}),
                      _client(lambda r: httpx.Response(200, json={"neo4j_version": "5.20.0"}))))
    arango = _run(da.run("arangodb", _getter({"SHOWME_ARANGO_URL": "https://ar.example.test"}),
                         _client(lambda r: httpx.Response(200, json={"server": "arango", "version": "3.12"}))))
    influx = _run(da.run("influxdb", _getter({"SHOWME_INFLUXDB_URL": "https://influx.example.test"}),
                         _client(lambda r: httpx.Response(204, headers={"X-Influxdb-Version": "2.7.1"}))))
    assert neo["detail"] == {"version": "5.20.0"}
    assert arango["detail"] == {"version": "3.12"}
    assert influx["status"] == "ok" and influx["detail"] == {"version": "2.7.1"}


def test_network_failure_is_a_reason_that_names_the_error_type_and_hides_the_token():
    def handler(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused for bearer tok-SECRET-123")

    out = _run(da.run("dropbox", _getter({"DROPBOX_ACCESS_TOKEN": "tok-SECRET-123"}), _client(handler)))
    assert out["status"] == "provider_unavailable"
    assert out["reason"].startswith("ConnectError")
    assert "tok-SECRET-123" not in json.dumps(out)


def test_dropbox_box_onedrive_send_the_bearer_token_and_report_ok():
    seen: dict[str, str] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen[request.url.host] = request.headers.get("Authorization", "")
        if request.url.host == "graph.microsoft.com":
            return httpx.Response(200, json={"driveType": "personal"})
        return httpx.Response(200, json={})

    get = _getter({"DROPBOX_ACCESS_TOKEN": "dbx", "BOX_ACCESS_TOKEN": "box", "ONEDRIVE_ACCESS_TOKEN": "od"})
    client = _client(handler)
    assert _run(da.run("dropbox", get, client))["status"] == "ok"
    assert _run(da.run("box", get, client))["status"] == "ok"
    od = _run(da.run("onedrive", get, client))
    assert seen == {"api.dropboxapi.com": "Bearer dbx", "api.box.com": "Bearer box",
                    "graph.microsoft.com": "Bearer od"}
    assert od["detail"] == {"driveType": "personal"}


def test_refused_bearer_token_says_so_without_echoing_it():
    out = _run(da.run("box", _getter({"BOX_ACCESS_TOKEN": "bx-999"}),
                      _client(lambda r: httpx.Response(401, json={"error": "invalid"}))))
    assert out["status"] == "provider_unavailable"
    assert "refused the credentials" in out["reason"]
    assert "bx-999" not in json.dumps(out)


# --------------------------------------------------------------------------- AWS probes


def test_s3_list_buckets_is_signed_and_counts_buckets_it_can_see():
    body = (
        "<ListAllMyBucketsResult><Buckets><Bucket><Name>a</Name></Bucket>"
        "<Bucket><Name>b</Name></Bucket></Buckets></ListAllMyBucketsResult>"
    )
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["auth"] = request.headers["Authorization"]
        seen["sha"] = request.headers["x-amz-content-sha256"]
        return httpx.Response(200, text=body)

    get = _getter({"AWS_ACCESS_KEY_ID": "AKTEST", "AWS_SECRET_ACCESS_KEY": "SKTEST"})
    out = _run(da.run("s3", get, _client(handler)))
    assert out["status"] == "ok"
    assert out["detail"] == {"buckets_visible": 2}
    assert seen["auth"].startswith("AWS4-HMAC-SHA256 Credential=AKTEST/")
    assert "/us-east-1/s3/aws4_request" in seen["auth"]
    assert "SKTEST" not in seen["auth"]


def test_s3_compatible_endpoint_uses_its_own_variables_and_region():
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["host"] = request.url.host
        seen["auth"] = request.headers["Authorization"]
        return httpx.Response(200, text="<ListAllMyBucketsResult></ListAllMyBucketsResult>")

    get = _getter({
        "SHOWME_WASABI_ENDPOINT": "https://s3.wasabisys.example.test",
        "SHOWME_WASABI_ACCESS_KEY_ID": "WAK",
        "SHOWME_WASABI_SECRET_ACCESS_KEY": "WSK",
    })
    out = _run(da.run("wasabi", get, _client(handler)))
    assert out["status"] == "ok"
    assert out["detail"] == {"buckets_visible": 0}
    assert seen["host"] == "s3.wasabisys.example.test"
    assert "WAK/" in seen["auth"]


def test_s3_refused_keys_are_reported_without_the_secret():
    get = _getter({"AWS_ACCESS_KEY_ID": "AKX", "AWS_SECRET_ACCESS_KEY": "SECRET-VALUE-1"})
    out = _run(da.run("s3", get, _client(lambda r: httpx.Response(403, text="denied"))))
    assert out["status"] == "provider_unavailable"
    assert "SECRET-VALUE-1" not in json.dumps(out)


def test_dynamodb_list_tables_posts_the_documented_target_and_reads_the_first_page():
    seen = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["target"] = request.headers["X-Amz-Target"]
        seen["body"] = json.loads(request.content)
        seen["url"] = str(request.url)
        return httpx.Response(200, json={"TableNames": ["prices"]})

    get = _getter({"AWS_ACCESS_KEY_ID": "AK", "AWS_SECRET_ACCESS_KEY": "SK", "AWS_REGION": "eu-west-1"})
    out = _run(da.run("dynamodb", get, _client(handler)))
    assert out["status"] == "ok"
    assert seen["target"] == "DynamoDB_20120810.ListTables"
    assert seen["body"] == {"Limit": 1}
    assert seen["url"] == "https://dynamodb.eu-west-1.amazonaws.com/"
    assert out["detail"] == {"tables_in_first_page": 1, "region": "eu-west-1"}


# --------------------------------------------------------------------------- Redis (local socket)


class _FakeRedis:
    """A one-thread RESP server on 127.0.0.1 that answers AUTH, SELECT and PING."""

    def __init__(self, password: str | None = None):
        self.password = password
        self.commands: list[list[str]] = []
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(1)
        self.port = self.sock.getsockname()[1]
        self.thread = threading.Thread(target=self._serve, daemon=True)
        self.thread.start()

    def _serve(self) -> None:
        conn, _ = self.sock.accept()
        reader = conn.makefile("rb")
        authed = self.password is None
        try:
            while True:
                header = reader.readline()
                if not header:
                    break
                count = int(header[1:].strip())
                args = []
                for _ in range(count):
                    size = int(reader.readline()[1:].strip())
                    args.append(reader.read(size).decode())
                    reader.readline()
                self.commands.append(args)
                name = args[0].upper()
                if name == "AUTH":
                    authed = args[1] == self.password
                    reply = b"+OK\r\n" if authed else b"-WRONGPASS invalid username-password pair\r\n"
                elif not authed:
                    reply = b"-NOAUTH Authentication required.\r\n"
                elif name == "PING":
                    reply = b"+PONG\r\n"
                elif name == "SELECT":
                    reply = b"+OK\r\n"
                else:
                    reply = b"-ERR unknown\r\n"
                conn.sendall(reply)
        finally:
            reader.close()
            conn.close()
            self.sock.close()

    def close(self) -> None:
        self.thread.join(timeout=5)


def test_redis_ping_over_a_local_socket_is_ok():
    server = _FakeRedis()
    out = _run(da.run("redis", _getter({"SHOWME_REDIS_URL": f"redis://127.0.0.1:{server.port}/0"})))
    server.close()
    assert out["status"] == "ok"
    assert out["detail"] == {"reply": "PONG"}
    assert server.commands == [["PING"]]


def test_redis_password_in_url_is_sent_with_auth_before_ping():
    server = _FakeRedis(password="pw-123")
    out = _run(da.run("redis", _getter({"SHOWME_REDIS_URL": f"redis://:pw-123@127.0.0.1:{server.port}"})))
    server.close()
    assert out["status"] == "ok"
    assert server.commands[0] == ["AUTH", "pw-123"]
    assert server.commands[1] == ["PING"]


def test_redis_wrong_password_is_refused_and_the_password_is_not_echoed():
    server = _FakeRedis(password="right")
    out = _run(da.run("redis", _getter({"SHOWME_REDIS_URL": f"redis://:wrongpw-9@127.0.0.1:{server.port}"})))
    server.close()
    assert out["status"] == "provider_unavailable"
    assert "WRONGPASS" in out["reason"]
    assert "wrongpw-9" not in json.dumps(out)


def test_redis_closed_port_is_provider_unavailable():
    probe = socket.socket()
    probe.bind(("127.0.0.1", 0))
    port = probe.getsockname()[1]
    probe.close()
    out = _run(da.run("redis", _getter({"SHOWME_REDIS_URL": f"redis://127.0.0.1:{port}"})))
    assert out["status"] == "provider_unavailable"


def test_redis_url_with_wrong_scheme_is_an_input_error():
    out = _run(da.run("redis", _getter({"SHOWME_REDIS_URL": "http://127.0.0.1:6379"})))
    assert out["status"] == "input_error"


# --------------------------------------------------------------------------- FTP (fake client)


class _FakeFTP:
    last: dict = {}

    def __init__(self, timeout=None):
        _FakeFTP.last = {"timeout": timeout}

    def connect(self, host, port):
        _FakeFTP.last.update(host=host, port=port)

    def login(self, user="anonymous", passwd=""):
        _FakeFTP.last.update(user=user, passwd=passwd)
        if user == "bad":
            raise da.ftplib.error_perm("530 Login incorrect")

    def pwd(self):
        return "/pub"

    def quit(self):
        _FakeFTP.last["quit"] = True

    def close(self):
        _FakeFTP.last["closed"] = True


def test_ftp_anonymous_login_reports_the_working_directory(monkeypatch):
    monkeypatch.setattr(da.ftplib, "FTP", _FakeFTP)
    out = _run(da.run("ftp", _getter({"SHOWME_FTP_HOST": "files.example.test:2121"})))
    assert out["status"] == "ok"
    assert out["detail"] == {"working_directory": "/pub"}
    assert _FakeFTP.last["host"] == "files.example.test" and _FakeFTP.last["port"] == 2121


def test_ftp_refused_login_names_the_error_without_the_password(monkeypatch):
    monkeypatch.setattr(da.ftplib, "FTP", _FakeFTP)
    out = _run(da.run("ftp", _getter({"SHOWME_FTP_HOST": "files.example.test", "SHOWME_FTP_USER": "bad",
                                      "SHOWME_FTP_PASSWORD": "hunter22"})))
    assert out["status"] == "provider_unavailable"
    assert "hunter22" not in json.dumps(out)


# --------------------------------------------------------------------------- through the catalogue


def test_declared_connector_turns_ready_only_after_a_real_successful_probe(monkeypatch):
    monkeypatch.setenv("SHOWME_ELASTICSEARCH_URL", "https://es.example.test")
    assert cc.connector_by_id("nosql/elasticsearch")["status"] == "not_configured"
    client = _client(lambda r: httpx.Response(200, json={"status": "yellow", "number_of_nodes": 1}))
    out = _run(cc.test_connector("nosql/elasticsearch", client=client))
    assert out["status"] == "ok"
    assert out["detail"]["cluster_status"] == "yellow"
    assert cc.connector_by_id("nosql/elasticsearch")["status"] == "ready"


def test_declared_connector_failure_is_an_error_state_not_ready(monkeypatch):
    monkeypatch.setenv("SHOWME_COUCHDB_URL", "https://couch.example.test")
    out = _run(cc.test_connector("nosql/couchdb", client=_client(lambda r: httpx.Response(500))))
    assert out["status"] == "provider_unavailable"
    assert cc.connector_by_id("nosql/couchdb")["status"] == "error"


def test_built_in_probe_without_its_variables_names_the_variable_and_calls_nothing():
    calls = []
    out = _run(cc.test_connector("cloud_storage/dropbox", client=_client(lambda r: calls.append(r) or httpx.Response(200))))
    assert out["status"] == "key_missing"
    assert out["key_env"] == "DROPBOX_ACCESS_TOKEN"
    assert calls == []


def test_dropbox_rpc_without_arguments_sends_the_json_null_body():
    seen: dict[str, object] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        seen["body"] = request.content
        seen["type"] = request.headers.get("Content-Type")
        return httpx.Response(200, json={"account_id": "dbid:x"})

    out = _run(da.run("dropbox", _getter({"DROPBOX_ACCESS_TOKEN": "dbx"}), _client(handler)))
    assert out["status"] == "ok"
    assert seen == {"body": b"null", "type": "application/json"}
