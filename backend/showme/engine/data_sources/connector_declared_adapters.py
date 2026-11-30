"""Built-in probes for declared connectors, using only the standard library and httpx.

``connector_declared`` lists database, cloud-storage, NoSQL and streaming connectors. A
connector listed there can only become ready when a real call succeeds. This module holds
the calls that need no extra package:

* HTTP/JSON services: Elasticsearch, OpenSearch, CouchDB, ClickHouse, Neo4j, ArangoDB,
  InfluxDB, and the Dropbox, Box and OneDrive REST APIs (bearer token);
* AWS Signature Version 4 requests written here: S3 ListBuckets (also for Wasabi,
  Cloudflare R2 and MinIO through their endpoints) and DynamoDB ListTables;
* Redis (RESP over a socket) and FTP (``ftplib``).

Every probe reads its settings through the ``get`` callable (environment variable first,
Preferences vault second), never echoes a secret, and returns one of:

* ``{"status": "ok", "source", "latency_ms", "detail": {...}}``;
* ``{"status": "provider_unavailable" | "input_error", "reason": str, "latency_ms"}``.

A probe that cannot run says why. It never returns a guessed value.
"""

from __future__ import annotations

import asyncio
import ftplib
import hashlib
import hmac
import json
import re
import socket
import ssl
import time
from collections.abc import Awaitable, Callable
from datetime import datetime, timezone
from typing import Any
from urllib.parse import parse_qsl, quote, unquote, urlsplit, urlunsplit

import httpx

from showme.providers.base import redact_secrets

TIMEOUT_S = 10.0
_MAX_REASON = 200

Getter = Callable[[str], str]
Probe = Callable[[Getter, "httpx.AsyncClient | None"], Awaitable[dict[str, Any]]]


# --------------------------------------------------------------------------- helpers


def _reason(exc: BaseException, *secrets: str | None) -> str:
    """The exception type and a redacted message. Never a full URL or a credential."""
    text = redact_secrets(str(exc) or "", *secrets)
    return f"{type(exc).__name__}: {text}"[:_MAX_REASON]


def _input(reason: str) -> dict[str, Any]:
    return {"status": "input_error", "reason": reason, "latency_ms": None}


def _ms(value: float | None) -> int | None:
    return None if value is None else round(value)


def _down(reason: str, latency_ms: float | None = None) -> dict[str, Any]:
    return {"status": "provider_unavailable", "reason": reason, "latency_ms": _ms(latency_ms)}


def _ok(source: str, latency_ms: float, detail: dict[str, Any] | None = None) -> dict[str, Any]:
    return {"status": "ok", "source": source, "latency_ms": _ms(latency_ms), "detail": dict(detail or {})}


def _http_reason(code: int) -> str:
    if code in (401, 403):
        return f"The service refused the credentials (HTTP {code}). Check the access settings."
    if code == 404:
        return "The endpoint was not found (HTTP 404). Check the URL."
    if code >= 500:
        return f"The service returned an error (HTTP {code})."
    return f"The service answered HTTP {code}."


def split_url(raw: str) -> tuple[str, tuple[str, str] | None, str | None]:
    """(URL without credentials, basic auth or None, input error or None).

    Credentials in ``user:pass@host`` move into an Authorization header, so they never
    appear in a reason, a log line or the catalogue.
    """
    text = (raw or "").strip()
    try:
        parts = urlsplit(text)
    except ValueError:
        return text, None, "The URL is not valid."
    if parts.scheme not in ("http", "https"):
        return text, None, "The URL must start with http:// or https://."
    if not parts.hostname:
        return text, None, "The URL has no host name."
    netloc = parts.netloc.rsplit("@", 1)[-1]
    auth = None
    if parts.username is not None:
        auth = (unquote(parts.username), unquote(parts.password or ""))
    return urlunsplit((parts.scheme, netloc, parts.path, parts.query, "")), auth, None


async def _request(
    client: httpx.AsyncClient | None,
    method: str,
    url: str,
    *,
    auth: tuple[str, str] | None = None,
    headers: dict[str, str] | None = None,
    content: bytes | None = None,
    params: dict[str, str] | None = None,
    secrets: tuple[str | None, ...] = (),
) -> tuple[httpx.Response | None, float, str | None]:
    """One request. Returns (response, latency in ms, redacted transport error)."""
    owned = client is None
    active = client or httpx.AsyncClient(headers={"User-Agent": "showMe-connectors/1.0"})
    started = time.perf_counter()
    try:
        response = await active.request(
            method,
            url,
            auth=httpx.BasicAuth(*auth) if auth else None,
            headers=headers,
            content=content,
            params=params,
            timeout=TIMEOUT_S,
        )
    except Exception as exc:  # noqa: BLE001 - a network failure is a status, not a crash
        return None, (time.perf_counter() - started) * 1000, _reason(exc, *secrets)
    finally:
        if owned:
            await active.aclose()
    return response, (time.perf_counter() - started) * 1000, None


def _json_dict(response: httpx.Response) -> dict[str, Any] | None:
    try:
        body = response.json()
    except ValueError:
        return None
    return body if isinstance(body, dict) else None


# --------------------------------------------------------------------------- AWS SigV4


def _hmac(key: bytes, msg: str) -> bytes:
    return hmac.new(key, msg.encode("utf-8"), hashlib.sha256).digest()


def _canonical_query(query: str) -> str:
    pairs = sorted(
        (quote(k, safe="-_.~"), quote(v, safe="-_.~")) for k, v in parse_qsl(query, keep_blank_values=True)
    )
    return "&".join(f"{k}={v}" for k, v in pairs)


def sigv4_headers(
    method: str,
    url: str,
    *,
    region: str,
    service: str,
    access_key: str,
    secret_key: str,
    body: bytes = b"",
    headers: dict[str, str] | None = None,
    sign_payload_header: bool = False,
    now: datetime | None = None,
) -> dict[str, str]:
    """AWS Signature Version 4 headers for one request.

    Returns x-amz-date, Authorization, the given extra headers, and x-amz-content-sha256
    when ``sign_payload_header`` is set (S3 requires it). The Host header is left to the
    HTTP client, which sends the same host that is signed here.
    """
    parts = urlsplit(url)
    stamp = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    amz_date = stamp.strftime("%Y%m%dT%H%M%SZ")
    date_stamp = stamp.strftime("%Y%m%d")
    payload_hash = hashlib.sha256(body).hexdigest()
    signed: dict[str, str] = {"host": parts.netloc.rsplit("@", 1)[-1], "x-amz-date": amz_date}
    if sign_payload_header:
        signed["x-amz-content-sha256"] = payload_hash
    for key, value in (headers or {}).items():
        signed[key.lower()] = " ".join(str(value).split())
    names = sorted(signed)
    canonical_headers = "".join(f"{name}:{signed[name]}\n" for name in names)
    signed_headers = ";".join(names)
    canonical_uri = quote(parts.path or "/", safe="/~-_.")
    canonical_request = "\n".join(
        [method.upper(), canonical_uri, _canonical_query(parts.query), canonical_headers, signed_headers, payload_hash]
    )
    scope = f"{date_stamp}/{region}/{service}/aws4_request"
    to_sign = "\n".join(
        ["AWS4-HMAC-SHA256", amz_date, scope, hashlib.sha256(canonical_request.encode("utf-8")).hexdigest()]
    )
    key = _hmac(("AWS4" + secret_key).encode("utf-8"), date_stamp)
    for part in (region, service, "aws4_request"):
        key = _hmac(key, part)
    signature = hmac.new(key, to_sign.encode("utf-8"), hashlib.sha256).hexdigest()
    out = {name: value for name, value in signed.items() if name != "host"}
    out["Authorization"] = (
        f"AWS4-HMAC-SHA256 Credential={access_key}/{scope}, SignedHeaders={signed_headers}, Signature={signature}"
    )
    return out


# --------------------------------------------------------------------------- HTTP probes


async def _cluster_health(get: Getter, client: httpx.AsyncClient | None, env: str, label: str) -> dict[str, Any]:
    base, auth, bad = split_url(get(env))
    if bad:
        return _input(bad)
    secret = auth[1] if auth else None
    response, ms, err = await _request(client, "GET", base.rstrip("/") + "/_cluster/health", auth=auth,
                                       secrets=(secret,))
    if err:
        return _down(err, ms)
    if response.status_code != 200:
        return _down(_http_reason(response.status_code), ms)
    body = _json_dict(response)
    if body is None or "status" not in body:
        return _down(f"The {label} endpoint answered, but not with a cluster health document.", ms)
    return _ok(label, ms, {"cluster_status": body.get("status"), "nodes": body.get("number_of_nodes")})


async def _get_json_probe(
    get: Getter,
    client: httpx.AsyncClient | None,
    *,
    env: str,
    path: str,
    label: str,
    accept: Callable[[dict[str, Any] | None], bool],
    not_it: str,
    detail: Callable[[dict[str, Any] | None], dict[str, Any]],
) -> dict[str, Any]:
    base, auth, bad = split_url(get(env))
    if bad:
        return _input(bad)
    response, ms, err = await _request(client, "GET", base.rstrip("/") + path, auth=auth,
                                       headers={"Accept": "application/json"},
                                       secrets=(auth[1] if auth else None,))
    if err:
        return _down(err, ms)
    if response.status_code != 200:
        return _down(_http_reason(response.status_code), ms)
    body = _json_dict(response)
    if not accept(body):
        return _down(not_it, ms)
    return _ok(label, ms, detail(body))


async def _couchdb(get: Getter, client: httpx.AsyncClient | None) -> dict[str, Any]:
    return await _get_json_probe(
        get, client, env="SHOWME_COUCHDB_URL", path="/", label="CouchDB",
        accept=lambda b: b is not None and "couchdb" in b,
        not_it="The endpoint answered, but it is not a CouchDB server.",
        detail=lambda b: {"version": (b or {}).get("version")},
    )


async def _arangodb(get: Getter, client: httpx.AsyncClient | None) -> dict[str, Any]:
    return await _get_json_probe(
        get, client, env="SHOWME_ARANGO_URL", path="/_api/version", label="ArangoDB",
        accept=lambda b: b is not None and b.get("server") == "arango",
        not_it="The endpoint answered, but it is not an ArangoDB server.",
        detail=lambda b: {"version": (b or {}).get("version")},
    )


async def _neo4j(get: Getter, client: httpx.AsyncClient | None) -> dict[str, Any]:
    return await _get_json_probe(
        get, client, env="SHOWME_NEO4J_URL", path="/", label="Neo4j HTTP API",
        accept=lambda b: b is not None and "neo4j_version" in b,
        not_it="The endpoint answered, but it is not a Neo4j HTTP discovery document.",
        detail=lambda b: {"version": (b or {}).get("neo4j_version")},
    )


async def _clickhouse(get: Getter, client: httpx.AsyncClient | None) -> dict[str, Any]:
    base, auth, bad = split_url(get("SHOWME_CLICKHOUSE_URL"))
    if bad:
        return _input(bad)
    response, ms, err = await _request(client, "GET", base.rstrip("/") + "/", auth=auth,
                                       params={"query": "SELECT 1"},
                                       secrets=(auth[1] if auth else None,))
    if err:
        return _down(err, ms)
    if response.status_code != 200:
        return _down(_http_reason(response.status_code), ms)
    if response.text.strip() != "1":
        return _down("The endpoint answered, but SELECT 1 did not return 1.", ms)
    return _ok("ClickHouse HTTP", ms)


async def _influxdb(get: Getter, client: httpx.AsyncClient | None) -> dict[str, Any]:
    base, auth, bad = split_url(get("SHOWME_INFLUXDB_URL"))
    if bad:
        return _input(bad)
    response, ms, err = await _request(client, "GET", base.rstrip("/") + "/ping", auth=auth,
                                       secrets=(auth[1] if auth else None,))
    if err:
        return _down(err, ms)
    if response.status_code not in (200, 204):
        return _down(_http_reason(response.status_code), ms)
    return _ok("InfluxDB /ping", ms, {"version": response.headers.get("X-Influxdb-Version")})


async def _bearer_probe(
    get: Getter,
    client: httpx.AsyncClient | None,
    *,
    token_env: str,
    url: str,
    method: str,
    label: str,
    detail_key: str | None,
    body: bytes | None = None,
) -> dict[str, Any]:
    token = get(token_env)
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/json"}
    if body is not None:
        headers["Content-Type"] = "application/json"
    response, ms, err = await _request(client, method, url, headers=headers, content=body,
                                       secrets=(token,))
    if err:
        return _down(err, ms)
    if response.status_code != 200:
        return _down(_http_reason(response.status_code), ms)
    detail: dict[str, Any] = {}
    if detail_key:
        detail[detail_key] = (_json_dict(response) or {}).get(detail_key)
    return _ok(label, ms, detail)


async def _dropbox(get: Getter, client: httpx.AsyncClient | None) -> dict[str, Any]:
    # Dropbox RPC routes without arguments take the JSON body "null"; an empty body is refused.
    return await _bearer_probe(get, client, token_env="DROPBOX_ACCESS_TOKEN",
                               url="https://api.dropboxapi.com/2/users/get_current_account", method="POST",
                               label="Dropbox API", detail_key=None, body=b"null")


async def _box(get: Getter, client: httpx.AsyncClient | None) -> dict[str, Any]:
    return await _bearer_probe(get, client, token_env="BOX_ACCESS_TOKEN", url="https://api.box.com/2/users/me",
                               method="GET", label="Box API", detail_key=None)


async def _onedrive(get: Getter, client: httpx.AsyncClient | None) -> dict[str, Any]:
    return await _bearer_probe(get, client, token_env="ONEDRIVE_ACCESS_TOKEN",
                               url="https://graph.microsoft.com/v1.0/me/drive", method="GET",
                               label="Microsoft Graph (OneDrive)", detail_key="driveType")


# --------------------------------------------------------------------------- AWS probes


async def _s3_list_buckets(
    client: httpx.AsyncClient | None,
    *,
    endpoint: str,
    region: str,
    access_key: str,
    secret_key: str,
    label: str,
) -> dict[str, Any]:
    base, auth, bad = split_url(endpoint)
    if bad:
        return _input(bad)
    url = base.rstrip("/") + "/"
    headers = sigv4_headers("GET", url, region=region, service="s3", access_key=access_key,
                            secret_key=secret_key, sign_payload_header=True)
    response, ms, err = await _request(client, "GET", url, headers=headers, secrets=(access_key, secret_key))
    if err:
        return _down(err, ms)
    if response.status_code != 200:
        return _down(_http_reason(response.status_code), ms)
    if "ListAllMyBucketsResult" not in response.text:
        return _down(f"The {label} endpoint answered, but not with a bucket list.", ms)
    return _ok(label, ms, {"buckets_visible": len(re.findall(r"<Bucket>", response.text))})


async def _aws_s3(get: Getter, client: httpx.AsyncClient | None) -> dict[str, Any]:
    return await _s3_list_buckets(
        client, endpoint="https://s3.amazonaws.com", region="us-east-1",
        access_key=get("AWS_ACCESS_KEY_ID"), secret_key=get("AWS_SECRET_ACCESS_KEY"), label="Amazon S3",
    )


def _s3_compatible(label: str, prefix: str, region: str) -> Probe:
    async def probe(get: Getter, client: httpx.AsyncClient | None) -> dict[str, Any]:
        return await _s3_list_buckets(
            client, endpoint=get(f"{prefix}_ENDPOINT"), region=region,
            access_key=get(f"{prefix}_ACCESS_KEY_ID"), secret_key=get(f"{prefix}_SECRET_ACCESS_KEY"), label=label,
        )

    return probe


async def _dynamodb(get: Getter, client: httpx.AsyncClient | None) -> dict[str, Any]:
    access, secret = get("AWS_ACCESS_KEY_ID"), get("AWS_SECRET_ACCESS_KEY")
    region = get("AWS_REGION") or get("AWS_DEFAULT_REGION") or "us-east-1"
    url = f"https://dynamodb.{region}.amazonaws.com/"
    body = json.dumps({"Limit": 1}).encode("utf-8")
    target = {"Content-Type": "application/x-amz-json-1.0", "X-Amz-Target": "DynamoDB_20120810.ListTables"}
    headers = sigv4_headers("POST", url, region=region, service="dynamodb", access_key=access,
                            secret_key=secret, body=body, headers=target)
    response, ms, err = await _request(client, "POST", url, headers=headers, content=body, secrets=(access, secret))
    if err:
        return _down(err, ms)
    if response.status_code != 200:
        return _down(_http_reason(response.status_code), ms)
    payload = _json_dict(response)
    if payload is None or not isinstance(payload.get("TableNames"), list):
        return _down("DynamoDB answered, but not with a table list.", ms)
    return _ok("Amazon DynamoDB", ms, {"tables_in_first_page": len(payload["TableNames"]), "region": region})


# --------------------------------------------------------------------------- Redis and FTP


def _resp_command(*args: str) -> bytes:
    """One Redis command as a RESP array of bulk strings."""
    out = [f"*{len(args)}\r\n".encode()]
    for arg in args:
        data = arg.encode("utf-8")
        out.append(f"${len(data)}\r\n".encode() + data + b"\r\n")
    return b"".join(out)


def _redis_ping_sync(raw: str) -> dict[str, Any]:
    """PING, after AUTH and SELECT when the URL carries them, over a plain or TLS socket."""
    try:
        parts = urlsplit((raw or "").strip())
    except ValueError:
        return _input("The URL is not valid.")
    if parts.scheme not in ("redis", "rediss"):
        return _input("The URL must start with redis:// or rediss://.")
    if not parts.hostname:
        return _input("The URL has no host name.")
    host, port = parts.hostname, parts.port or 6379
    password = unquote(parts.password) if parts.password else None
    db = (parts.path or "").lstrip("/")
    started = time.perf_counter()
    try:
        with socket.create_connection((host, port), timeout=TIMEOUT_S) as raw_sock:
            sock: socket.socket = raw_sock
            if parts.scheme == "rediss":
                sock = ssl.create_default_context().wrap_socket(raw_sock, server_hostname=host)
            reader = sock.makefile("rb")

            def call(*args: str) -> str:
                sock.sendall(_resp_command(*args))
                line = reader.readline().decode("utf-8", "replace").rstrip("\r\n")
                if line.startswith("-"):
                    raise _RedisRefused(line[1:].split(" ", 1)[0] or "error")
                return line

            if password:
                call("AUTH", password)
            if db.isdigit() and db != "0":
                call("SELECT", db)
            reply = call("PING")
    except _RedisRefused as exc:
        return _down(f"Redis refused the command: {exc}.")
    except (OSError, ssl.SSLError) as exc:
        return _down(_reason(exc, password))
    if reply != "+PONG":
        return _down("Redis answered, but not with PONG.")
    return _ok("Redis (RESP)", (time.perf_counter() - started) * 1000, {"reply": "PONG"})


class _RedisRefused(Exception):
    """The server answered with a RESP error line (for example NOAUTH or WRONGPASS)."""


async def _redis(get: Getter, client: httpx.AsyncClient | None) -> dict[str, Any]:
    return await asyncio.to_thread(_redis_ping_sync, get("SHOWME_REDIS_URL"))


def _ftp_sync(host_spec: str, user: str, password: str) -> dict[str, Any]:
    spec = (host_spec or "").strip()
    if "://" in spec:
        spec = spec.split("://", 1)[1]
    spec = spec.split("/", 1)[0]
    host, _, port_text = spec.partition(":")
    if not host:
        return _input("The host name is empty.")
    try:
        port = int(port_text) if port_text else 21
    except ValueError:
        return _input("The port is not a number.")
    started = time.perf_counter()
    ftp = ftplib.FTP(timeout=TIMEOUT_S)
    try:
        ftp.connect(host, port)
        if user:
            ftp.login(user, password)
        else:
            ftp.login()
        cwd = ftp.pwd()
        ftp.quit()
    except (ftplib.all_errors, OSError) as exc:
        try:
            ftp.close()
        except OSError:
            pass
        return _down(_reason(exc, password or None, user or None))
    return _ok("FTP", (time.perf_counter() - started) * 1000, {"working_directory": cwd})


async def _ftp(get: Getter, client: httpx.AsyncClient | None) -> dict[str, Any]:
    return await asyncio.to_thread(_ftp_sync, get("SHOWME_FTP_HOST"), get("SHOWME_FTP_USER"),
                                   get("SHOWME_FTP_PASSWORD"))


# --------------------------------------------------------------------------- registry

ADAPTERS: dict[str, Probe] = {
    "elasticsearch": lambda g, c: _cluster_health(g, c, "SHOWME_ELASTICSEARCH_URL", "Elasticsearch"),
    "opensearch": lambda g, c: _cluster_health(g, c, "SHOWME_OPENSEARCH_URL", "OpenSearch"),
    "couchdb": _couchdb,
    "clickhouse": _clickhouse,
    "neo4j": _neo4j,
    "arangodb": _arangodb,
    "influxdb": _influxdb,
    "dropbox": _dropbox,
    "box": _box,
    "onedrive": _onedrive,
    "s3": _aws_s3,
    "wasabi": _s3_compatible("Wasabi", "SHOWME_WASABI", "us-east-1"),
    "cloudflare_r2": _s3_compatible("Cloudflare R2", "SHOWME_R2", "auto"),
    "minio": _s3_compatible("MinIO", "SHOWME_MINIO", "us-east-1"),
    "dynamodb": _dynamodb,
    "redis": _redis,
    "ftp": _ftp,
}


async def run(adapter: str, get: Getter, client: httpx.AsyncClient | None = None) -> dict[str, Any]:
    """Run the built-in probe named ``adapter``. An unknown name is an input error."""
    probe = ADAPTERS.get(adapter)
    if probe is None:
        return _input(f"No built-in probe is named {adapter!r}.")
    try:
        return await probe(get, client)
    except Exception as exc:  # noqa: BLE001 - a probe bug must not break the catalogue
        return _down(_reason(exc))


__all__ = ["ADAPTERS", "run", "sigv4_headers", "split_url"]
