"""Driver-backed probes for declared connectors.

Each probe runs only when the connector's driver module imports and its settings are set.
The driver is imported lazily, so showMe adds no package dependency: a connector whose
driver is absent stays ``driver_missing`` (the catalogue names the exact module), and a
connector whose driver is present but whose settings are missing says which variable.

A probe makes one real call (a ping, a version query, a list of buckets or topics). Only a
successful call returns ``{"status": "ok"}``; the caller then records the success in
``connector_state`` and the connector becomes ready. Errors are redacted: no URL, password
or key is echoed.

``PROBES`` maps a connector name to ``(module to import, env names, probe function)``.
"""

from __future__ import annotations

import asyncio
import importlib
import os
import threading
import time
import uuid
from collections.abc import Callable
from types import ModuleType
from typing import Any
from urllib.parse import unquote, urlsplit

from showme.engine.data_sources.connector_declared_adapters import _down, _input, _ok, _reason

Getter = Callable[[str], str]
SyncProbe = Callable[[Getter, ModuleType], dict[str, Any]]


def _elapsed(started: float) -> float:
    return (time.perf_counter() - started) * 1000


def _need(get: Getter, *names: str) -> dict[str, Any] | None:
    missing = [n for n in names if not get(n)]
    if missing:
        return _input(f"Set {', '.join(missing)} (environment variable or Preferences vault) to test this connector.")
    return None


def _host_port(raw: str, default_port: int) -> tuple[str, int]:
    """host and port from ``host``, ``host:port`` or ``scheme://user:pass@host:port/path``."""
    text = raw.strip()
    if "://" in text:
        parts = urlsplit(text)
        return parts.hostname or "", parts.port or default_port
    host, _, port = text.partition(":")
    return host, int(port) if port.isdigit() else default_port


def _split_list(raw: str) -> list[str]:
    return [item.strip() for item in raw.split(",") if item.strip()]


def _version(row: Any) -> str | None:
    return str(row[0])[:120] if row else None


# --------------------------------------------------------------------------- SQL databases


def _pg_probe(env: str, source: str, default_port: int = 5432) -> SyncProbe:
    def probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
        t0 = time.perf_counter()
        missing = _need(get, env)
        if missing:
            return missing
        raw = get(env)
        parts = urlsplit(raw)
        if not parts.hostname:
            return _input("The URL has no host name.")
        conn = mod.connect(raw, connect_timeout=10)
        try:
            cur = conn.cursor()
            cur.execute("SELECT version()")
            row = cur.fetchone()
        finally:
            conn.close()
        return _ok(source, _elapsed(t0), {"server_version": _version(row), "port": parts.port or default_port})

    return probe


def _mysql_probe(env: str, source: str) -> SyncProbe:
    def probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
        t0 = time.perf_counter()
        missing = _need(get, env)
        if missing:
            return missing
        parts = urlsplit(get(env))
        if not parts.hostname:
            return _input("The URL has no host name.")
        conn = mod.connect(
            host=parts.hostname,
            port=parts.port or 3306,
            user=unquote(parts.username or ""),
            password=unquote(parts.password or ""),
            database=parts.path.lstrip("/") or None,
            connect_timeout=10,
        )
        try:
            cur = conn.cursor()
            cur.execute("SELECT VERSION()")
            row = cur.fetchone()
        finally:
            conn.close()
        return _ok(source, _elapsed(t0), {"server_version": _version(row)})

    return probe


def _braced(value: str) -> str:
    """An ODBC attribute value in braces; a closing brace inside it is doubled, as ODBC requires."""
    return "{" + value.replace("}", "}}") + "}"


def _mssql_odbc_string(raw: str) -> str | None:
    """The pyodbc connection string for SHOWME_MSSQL_URL.

    pyodbc expects an ODBC string (``DRIVER=...;SERVER=...;UID=...;PWD=...``), not a URL. A
    ``mssql://`` or ``sqlserver://`` URL is converted to one; text that already holds ``key=value``
    pairs passes through unchanged. None when a URL has no host or an invalid port.
    """
    text = raw.strip()
    if "://" not in text:
        return text
    try:
        parts = urlsplit(text)
        port = parts.port
    except ValueError:
        return None
    if parts.scheme.lower() not in ("mssql", "sqlserver") or not parts.hostname:
        return None
    database = unquote(parts.path.lstrip("/"))
    pairs = ["DRIVER={ODBC Driver 18 for SQL Server}", f"SERVER={parts.hostname},{port or 1433}"]
    if database:
        pairs.append(f"DATABASE={_braced(database)}")
    if parts.username:
        pairs.append(f"UID={_braced(unquote(parts.username))}")
    if parts.password is not None:
        pairs.append(f"PWD={_braced(unquote(parts.password))}")
    return ";".join(pairs) + ";"


def _mssql_probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
    t0 = time.perf_counter()
    missing = _need(get, "SHOWME_MSSQL_URL")
    if missing:
        return missing
    odbc = _mssql_odbc_string(get("SHOWME_MSSQL_URL"))
    if odbc is None:
        return _input("SHOWME_MSSQL_URL must be a mssql:// or sqlserver:// URL with a host, or an ODBC connection string.")
    conn = mod.connect(odbc, timeout=10)
    try:
        cur = conn.cursor()
        cur.execute("SELECT @@VERSION")
        row = cur.fetchone()
    finally:
        conn.close()
    return _ok("Microsoft SQL Server", _elapsed(t0), {"server_version": _version(row)})


def _oracle_probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
    t0 = time.perf_counter()
    missing = _need(get, "SHOWME_ORACLE_URL")
    if missing:
        return missing
    parts = urlsplit(get("SHOWME_ORACLE_URL"))
    if not parts.hostname:
        return _input("The URL has no host name.")
    dsn = f"{parts.hostname}:{parts.port or 1521}/{parts.path.lstrip('/')}"
    conn = mod.connect(user=unquote(parts.username or ""), password=unquote(parts.password or ""), dsn=dsn)
    try:
        cur = conn.cursor()
        cur.execute("SELECT banner FROM v$version WHERE ROWNUM = 1")
        row = cur.fetchone()
    finally:
        conn.close()
    return _ok("Oracle Database", _elapsed(t0), {"server_version": _version(row)})


def _snowflake_probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
    t0 = time.perf_counter()
    missing = _need(get, "SHOWME_SNOWFLAKE_ACCOUNT", "SHOWME_SNOWFLAKE_USER", "SHOWME_SNOWFLAKE_PASSWORD")
    if missing:
        return missing
    conn = mod.connect(
        account=get("SHOWME_SNOWFLAKE_ACCOUNT"),
        user=get("SHOWME_SNOWFLAKE_USER"),
        password=get("SHOWME_SNOWFLAKE_PASSWORD"),
        login_timeout=10,
    )
    try:
        cur = conn.cursor()
        cur.execute("SELECT CURRENT_VERSION()")
        row = cur.fetchone()
    finally:
        conn.close()
    return _ok("Snowflake", _elapsed(t0), {"server_version": _version(row)})


def _duckdb_probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
    t0 = time.perf_counter()
    missing = _need(get, "SHOWME_DUCKDB_PATH")
    if missing:
        return missing
    path = get("SHOWME_DUCKDB_PATH")
    if not os.path.isfile(path):
        return _input("The DuckDB file does not exist at the configured path.")
    con = mod.connect(path, read_only=True)
    try:
        row = con.execute("SELECT 1").fetchone()
    finally:
        con.close()
    return _ok("DuckDB", _elapsed(t0), {"select_one": int(row[0]) if row else None})


def _redshift_probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
    t0 = time.perf_counter()
    missing = _need(get, "SHOWME_REDSHIFT_URL")
    if missing:
        return missing
    parts = urlsplit(get("SHOWME_REDSHIFT_URL"))
    if not parts.hostname:
        return _input("The URL has no host name.")
    conn = mod.connect(
        host=parts.hostname,
        port=parts.port or 5439,
        database=parts.path.lstrip("/") or None,
        user=unquote(parts.username or ""),
        password=unquote(parts.password or ""),
    )
    try:
        cur = conn.cursor()
        cur.execute("SELECT version()")
        row = cur.fetchone()
    finally:
        conn.close()
    return _ok("Amazon Redshift", _elapsed(t0), {"server_version": _version(row)})


def _db2_probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
    t0 = time.perf_counter()
    missing = _need(get, "SHOWME_DB2_URL")
    if missing:
        return missing
    conn = mod.connect(get("SHOWME_DB2_URL"), "", "")
    try:
        stmt = mod.exec_immediate(conn, "SELECT 1 FROM SYSIBM.SYSDUMMY1")
        row = mod.fetch_tuple(stmt) if stmt else None
    finally:
        mod.close(conn)
    return _ok("IBM Db2", _elapsed(t0), {"select_one": bool(row)})


# --------------------------------------------------------------------------- warehouses and cloud SDKs


def _bigquery_probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
    t0 = time.perf_counter()
    missing = _need(get, "GOOGLE_APPLICATION_CREDENTIALS")
    if missing:
        return missing
    client = mod.Client()
    client.query("SELECT 1 AS ok").result(timeout=20)
    return _ok("BigQuery", _elapsed(t0), {"project": str(getattr(client, "project", "") or "")})


def _gcs_probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
    t0 = time.perf_counter()
    missing = _need(get, "GOOGLE_APPLICATION_CREDENTIALS")
    if missing:
        return missing
    client = mod.Client()
    first = next(iter(client.list_buckets(max_results=1)), None)
    return _ok("Google Cloud Storage", _elapsed(t0), {"bucket_listed": first is not None})


def _azure_blob_probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
    t0 = time.perf_counter()
    missing = _need(get, "AZURE_STORAGE_CONNECTION_STRING")
    if missing:
        return missing
    service = mod.BlobServiceClient.from_connection_string(get("AZURE_STORAGE_CONNECTION_STRING"))
    first = next(iter(service.list_containers(results_per_page=1)), None)
    return _ok("Azure Blob Storage", _elapsed(t0), {"container_listed": first is not None})


def _firestore_probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
    t0 = time.perf_counter()
    missing = _need(get, "GOOGLE_APPLICATION_CREDENTIALS")
    if missing:
        return missing
    client = mod.Client()
    first = next(iter(client.collections()), None)
    return _ok("Google Firestore", _elapsed(t0), {"collection_listed": first is not None})


def _pubsub_probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
    t0 = time.perf_counter()
    missing = _need(get, "GOOGLE_APPLICATION_CREDENTIALS", "SHOWME_PUBSUB_PROJECT")
    if missing:
        return missing
    client = mod.PublisherClient()
    topics = list(client.list_topics(request={"project": f"projects/{get('SHOWME_PUBSUB_PROJECT')}"}))
    return _ok("Google Pub/Sub", _elapsed(t0), {"topics": len(topics)})


def _google_drive_probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
    t0 = time.perf_counter()
    missing = _need(get, "GOOGLE_DRIVE_TOKEN_FILE")
    if missing:
        return missing
    creds_mod = importlib.import_module("google.oauth2.credentials")
    creds = creds_mod.Credentials.from_authorized_user_file(get("GOOGLE_DRIVE_TOKEN_FILE"))
    service = mod.build("drive", "v3", credentials=creds, cache_discovery=False)
    result = service.files().list(pageSize=1, fields="files(id)").execute()
    return _ok("Google Drive", _elapsed(t0), {"files_listed": len(result.get("files", []))})


def _backblaze_probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
    t0 = time.perf_counter()
    missing = _need(get, "B2_KEY_ID", "B2_APPLICATION_KEY")
    if missing:
        return missing
    api = mod.B2Api(mod.InMemoryAccountInfo())
    api.authorize_account("production", get("B2_KEY_ID"), get("B2_APPLICATION_KEY"))
    buckets = list(api.list_buckets())
    return _ok("Backblaze B2", _elapsed(t0), {"buckets": len(buckets)})


def _sqs_probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
    t0 = time.perf_counter()
    missing = _need(get, "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY")
    if missing:
        return missing
    client = mod.client(
        "sqs",
        region_name=get("AWS_REGION") or get("AWS_DEFAULT_REGION") or "us-east-1",
        aws_access_key_id=get("AWS_ACCESS_KEY_ID"),
        aws_secret_access_key=get("AWS_SECRET_ACCESS_KEY"),
    )
    resp = client.list_queues(MaxResults=1)
    return _ok("Amazon SQS", _elapsed(t0), {"queues_listed": len(resp.get("QueueUrls", []) or [])})


def _kinesis_probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
    t0 = time.perf_counter()
    missing = _need(get, "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY")
    if missing:
        return missing
    client = mod.client(
        "kinesis",
        region_name=get("AWS_REGION") or get("AWS_DEFAULT_REGION") or "us-east-1",
        aws_access_key_id=get("AWS_ACCESS_KEY_ID"),
        aws_secret_access_key=get("AWS_SECRET_ACCESS_KEY"),
    )
    resp = client.list_streams(Limit=1)
    return _ok("Amazon Kinesis", _elapsed(t0), {"streams_listed": len(resp.get("StreamNames", []) or [])})


def _alibaba_oss_probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
    t0 = time.perf_counter()
    missing = _need(get, "SHOWME_OSS_ENDPOINT", "SHOWME_OSS_ACCESS_KEY_ID", "SHOWME_OSS_ACCESS_KEY_SECRET")
    if missing:
        return missing
    auth = mod.Auth(get("SHOWME_OSS_ACCESS_KEY_ID"), get("SHOWME_OSS_ACCESS_KEY_SECRET"))
    service = mod.Service(auth, get("SHOWME_OSS_ENDPOINT"))
    result = service.list_buckets(max_keys=1)
    return _ok("Alibaba Cloud OSS", _elapsed(t0), {"buckets_listed": len(list(result.buckets or []))})


def _azure_eventhubs_probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
    t0 = time.perf_counter()
    missing = _need(get, "SHOWME_EVENTHUB_CONNECTION")
    if missing:
        return missing
    client = mod.EventHubProducerClient.from_connection_string(get("SHOWME_EVENTHUB_CONNECTION"))
    try:
        props = client.get_eventhub_properties()
    finally:
        client.close()
    return _ok("Azure Event Hubs", _elapsed(t0), {"partitions": len(props.get("partition_ids", []) or [])})


# --------------------------------------------------------------------------- NoSQL and streaming


def _mongodb_probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
    t0 = time.perf_counter()
    missing = _need(get, "SHOWME_MONGODB_URL")
    if missing:
        return missing
    client = mod.MongoClient(get("SHOWME_MONGODB_URL"), serverSelectionTimeoutMS=10000)
    try:
        info = client.admin.command("ping")
    finally:
        client.close()
    return _ok("MongoDB", _elapsed(t0), {"ping_ok": bool(info.get("ok", 0))})


def _cassandra_probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
    t0 = time.perf_counter()
    missing = _need(get, "SHOWME_CASSANDRA_CONTACT_POINTS")
    if missing:
        return missing
    hosts = [_host_port(item, 9042)[0] for item in _split_list(get("SHOWME_CASSANDRA_CONTACT_POINTS"))]
    cluster = mod.Cluster(contact_points=hosts, connect_timeout=10)
    try:
        session = cluster.connect()
        row = session.execute("SELECT release_version FROM system.local").one()
    finally:
        cluster.shutdown()
    return _ok("Apache Cassandra", _elapsed(t0), {"release_version": str(row[0]) if row else None})


def _kafka_probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
    t0 = time.perf_counter()
    missing = _need(get, "SHOWME_KAFKA_BOOTSTRAP")
    if missing:
        return missing
    consumer = mod.KafkaConsumer(
        bootstrap_servers=_split_list(get("SHOWME_KAFKA_BOOTSTRAP")),
        request_timeout_ms=10000,
        api_version_auto_timeout_ms=10000,
    )
    try:
        topics = consumer.topics()
    finally:
        consumer.close()
    return _ok("Apache Kafka", _elapsed(t0), {"topics": len(topics)})


def _rabbitmq_probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
    t0 = time.perf_counter()
    missing = _need(get, "SHOWME_RABBITMQ_URL")
    if missing:
        return missing
    conn = mod.BlockingConnection(mod.URLParameters(get("SHOWME_RABBITMQ_URL")))
    try:
        open_now = bool(conn.is_open)
    finally:
        conn.close()
    return _ok("RabbitMQ", _elapsed(t0), {"connection_open": open_now})


_MQTT_CONNACK_TIMEOUT = 10.0


def _mqtt_reason_failed(reason_code: Any) -> bool:
    # paho-mqtt 2.x passes a ReasonCode object; 1.x passes an int where 0 means accepted.
    flag = getattr(reason_code, "is_failure", None)
    if isinstance(flag, bool):
        return flag
    return reason_code != 0


def _mqtt_probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
    t0 = time.perf_counter()
    missing = _need(get, "SHOWME_MQTT_BROKER")
    if missing:
        return missing
    host, port = _host_port(get("SHOWME_MQTT_BROKER"), 1883)
    try:
        client = mod.Client(mod.CallbackAPIVersion.VERSION2)  # paho-mqtt 2.x
    except AttributeError:
        client = mod.Client()  # paho-mqtt 1.x
    # A TCP connect alone does not prove a broker: only an accepted CONNACK counts as reachable.
    connack = threading.Event()
    refused: list[Any] = []

    def on_connect(_client: Any, _userdata: Any, _flags: Any, reason_code: Any, *_rest: Any) -> None:
        if _mqtt_reason_failed(reason_code):
            refused.append(reason_code)
        connack.set()

    client.on_connect = on_connect
    client.connect(host, port, 10)
    client.loop_start()
    try:
        if not connack.wait(_MQTT_CONNACK_TIMEOUT):
            raise TimeoutError("The MQTT broker did not acknowledge the connection in time.")
    finally:
        client.loop_stop()
        client.disconnect()
    if refused:
        raise ConnectionError("The MQTT broker refused the connection.")
    return _ok("MQTT broker", _elapsed(t0), {"host": host, "port": port, "connack": True})


def _couchbase_probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
    t0 = time.perf_counter()
    missing = _need(get, "SHOWME_COUCHBASE_URL", "SHOWME_COUCHBASE_USER", "SHOWME_COUCHBASE_PASSWORD")
    if missing:
        return missing
    options_mod = importlib.import_module("couchbase.options")
    auth = options_mod.PasswordAuthenticator(get("SHOWME_COUCHBASE_USER"), get("SHOWME_COUCHBASE_PASSWORD"))
    cluster = mod.Cluster(get("SHOWME_COUCHBASE_URL"), options_mod.ClusterOptions(auth))
    cluster.ping()
    return _ok("Couchbase", _elapsed(t0), {"ping_ok": True})


def _nats_probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
    t0 = time.perf_counter()
    missing = _need(get, "SHOWME_NATS_URL")
    if missing:
        return missing
    url = get("SHOWME_NATS_URL")

    async def _connect() -> bool:
        nc = await mod.connect(url, connect_timeout=10)
        try:
            return bool(nc.is_connected)
        finally:
            await nc.close()

    connected = asyncio.run(_connect())
    return _ok("NATS", _elapsed(t0), {"connected": connected})


def _sftp_probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
    t0 = time.perf_counter()
    missing = _need(get, "SHOWME_SFTP_HOST")
    if missing:
        return missing
    host, port = _host_port(get("SHOWME_SFTP_HOST"), 22)
    ssh = mod.SSHClient()
    # Known hosts only: an unknown host key is refused, never accepted silently.
    ssh.load_system_host_keys()
    ssh.set_missing_host_key_policy(mod.RejectPolicy())
    ssh.connect(
        host,
        port=port,
        username=get("SHOWME_SFTP_USER") or None,
        password=get("SHOWME_SFTP_PASSWORD") or None,
        timeout=10,
    )
    try:
        sftp = ssh.open_sftp()
        entries = sftp.listdir(".")
        sftp.close()
    finally:
        ssh.close()
    return _ok("SFTP server", _elapsed(t0), {"entries": len(entries)})


def _smb_probe(get: Getter, mod: ModuleType) -> dict[str, Any]:
    t0 = time.perf_counter()
    missing = _need(get, "SHOWME_SMB_SHARE")
    if missing:
        return missing
    share_path = get("SHOWME_SMB_SHARE").strip()
    server = share_path.lstrip("\\/").replace("/", "\\").split("\\")[0]
    connection_mod = mod
    session_mod = importlib.import_module("smbprotocol.session")
    tree_mod = importlib.import_module("smbprotocol.tree")
    conn = connection_mod.Connection(uuid.uuid4(), server, 445)
    conn.connect(timeout=10)
    try:
        session = session_mod.Session(conn, get("SHOWME_SMB_USER") or "", get("SHOWME_SMB_PASSWORD") or "")
        session.connect()
        tree = tree_mod.TreeConnect(session, share_path)
        tree.connect()
        tree.disconnect()
        session.disconnect()
    finally:
        conn.disconnect()
    return _ok("SMB network share", _elapsed(t0), {"share_connected": True})


# --------------------------------------------------------------------------- registry

# Upper bound on one driver-backed probe call (seconds). Past it the test reports a status, never hangs.
PROBE_TIMEOUT_S = 25.0

# name -> (module to import, env names that must be set, probe)
PROBES: dict[str, tuple[str, tuple[str, ...], SyncProbe]] = {
    "postgres": ("psycopg", ("SHOWME_POSTGRES_URL",), _pg_probe("SHOWME_POSTGRES_URL", "PostgreSQL")),
    "cockroachdb": ("psycopg", ("SHOWME_COCKROACH_URL",), _pg_probe("SHOWME_COCKROACH_URL", "CockroachDB", 26257)),
    "timescaledb": ("psycopg", ("SHOWME_TIMESCALE_URL",), _pg_probe("SHOWME_TIMESCALE_URL", "TimescaleDB")),
    "supabase": ("psycopg", ("SHOWME_SUPABASE_DB_URL",), _pg_probe("SHOWME_SUPABASE_DB_URL", "Supabase Postgres")),
    "questdb": ("psycopg", ("SHOWME_QUESTDB_URL",), _pg_probe("SHOWME_QUESTDB_URL", "QuestDB", 8812)),
    "mysql": ("pymysql", ("SHOWME_MYSQL_URL",), _mysql_probe("SHOWME_MYSQL_URL", "MySQL")),
    "mariadb": ("pymysql", ("SHOWME_MARIADB_URL",), _mysql_probe("SHOWME_MARIADB_URL", "MariaDB")),
    "tidb": ("pymysql", ("SHOWME_TIDB_URL",), _mysql_probe("SHOWME_TIDB_URL", "TiDB")),
    "mssql": ("pyodbc", ("SHOWME_MSSQL_URL",), _mssql_probe),
    "oracle": ("oracledb", ("SHOWME_ORACLE_URL",), _oracle_probe),
    "snowflake": ("snowflake.connector", ("SHOWME_SNOWFLAKE_ACCOUNT",), _snowflake_probe),
    "bigquery": ("google.cloud.bigquery", ("GOOGLE_APPLICATION_CREDENTIALS",), _bigquery_probe),
    "duckdb": ("duckdb", ("SHOWME_DUCKDB_PATH",), _duckdb_probe),
    "redshift": ("redshift_connector", ("SHOWME_REDSHIFT_URL",), _redshift_probe),
    "db2": ("ibm_db", ("SHOWME_DB2_URL",), _db2_probe),
    "gcs": ("google.cloud.storage", ("GOOGLE_APPLICATION_CREDENTIALS",), _gcs_probe),
    "azure_blob": ("azure.storage.blob", ("AZURE_STORAGE_CONNECTION_STRING",), _azure_blob_probe),
    "firestore": ("google.cloud.firestore", ("GOOGLE_APPLICATION_CREDENTIALS",), _firestore_probe),
    "pubsub": ("google.cloud.pubsub_v1", ("GOOGLE_APPLICATION_CREDENTIALS", "SHOWME_PUBSUB_PROJECT"), _pubsub_probe),
    "google_drive": ("googleapiclient.discovery", ("GOOGLE_DRIVE_TOKEN_FILE",), _google_drive_probe),
    "backblaze_b2": ("b2sdk.v2", ("B2_KEY_ID", "B2_APPLICATION_KEY"), _backblaze_probe),
    "sqs": ("boto3", ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"), _sqs_probe),
    "kinesis": ("boto3", ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"), _kinesis_probe),
    "alibaba_oss": ("oss2", ("SHOWME_OSS_ENDPOINT",), _alibaba_oss_probe),
    "azure_eventhubs": ("azure.eventhub", ("SHOWME_EVENTHUB_CONNECTION",), _azure_eventhubs_probe),
    "mongodb": ("pymongo", ("SHOWME_MONGODB_URL",), _mongodb_probe),
    "cassandra": ("cassandra.cluster", ("SHOWME_CASSANDRA_CONTACT_POINTS",), _cassandra_probe),
    "kafka": ("kafka", ("SHOWME_KAFKA_BOOTSTRAP",), _kafka_probe),
    "rabbitmq": ("pika", ("SHOWME_RABBITMQ_URL",), _rabbitmq_probe),
    "mqtt": ("paho.mqtt.client", ("SHOWME_MQTT_BROKER",), _mqtt_probe),
    "couchbase": ("couchbase.cluster", ("SHOWME_COUCHBASE_URL",), _couchbase_probe),
    "nats": ("nats", ("SHOWME_NATS_URL",), _nats_probe),
    "sftp": ("paramiko", ("SHOWME_SFTP_HOST",), _sftp_probe),
    "smb": ("smbprotocol.connection", ("SHOWME_SMB_SHARE",), _smb_probe),
}


def has_probe(name: str) -> bool:
    return name in PROBES


def driver_module(name: str) -> str | None:
    entry = PROBES.get(name)
    return entry[0] if entry else None


async def run(name: str, get: Getter) -> dict[str, Any] | None:
    """Run the driver-backed probe for ``name``. None when the connector has no such probe.

    A driver that cannot be imported returns ``driver_missing`` naming the module. Errors
    come back redacted with the settings values removed.
    """
    entry = PROBES.get(name)
    if entry is None:
        return None
    module_name, env_names, probe = entry
    try:
        module = importlib.import_module(module_name)
    except ImportError:
        return {
            "status": "driver_missing",
            "driver": module_name,
            "latency_ms": None,
            "reason": f"The {module_name} driver is not installed in this build. showMe does not add packages; "
                      f"install it to use {name}.",
        }
    except Exception as exc:  # noqa: BLE001 - a broken native driver is a status, never a crash
        return _down(f"The {module_name} driver is installed but failed to load ({type(exc).__name__}).")
    secrets = tuple(get(env) for env in env_names)
    try:
        # Some drivers have no connect timeout of their own; the probe thread is abandoned past this bound.
        return await asyncio.wait_for(asyncio.to_thread(_call, probe, get, module, secrets),
                                      timeout=PROBE_TIMEOUT_S)
    except TimeoutError:
        return _down(f"The {name} probe did not answer within {PROBE_TIMEOUT_S:.0f} seconds.")
    except Exception as exc:  # noqa: BLE001 - never escape the catalogue
        return _down(_reason(exc, *secrets))


def _call(probe: SyncProbe, get: Getter, module: ModuleType, secrets: tuple[str, ...]) -> dict[str, Any]:
    try:
        return probe(get, module)
    except Exception as exc:  # noqa: BLE001 - a driver error is a status, not a crash
        return _down(_reason(exc, *secrets))


__all__ = ["PROBES", "driver_module", "has_probe", "run"]
