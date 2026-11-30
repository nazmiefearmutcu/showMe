"""Declared connectors: database, cloud-storage, NoSQL and streaming connectors that the
catalogue lists before a showMe adapter exists for them.

Each entry names what the connector needs (``env``: credential or path variables, and
``driver``: the Python module that talks to the service). showMe ships no such driver
and adds no package dependency, so a declared connector is never "ready" by default:

* a missing variable  -> ``key_missing`` naming the variable (the user sets it);
* a missing driver    -> ``driver_missing`` naming the module (the user installs it);
* both present, no adapter wired in this build -> ``adapter_pending``.

Two kinds of connector can run without a driver package:

* ``sqlite``: the driver is in the standard library, so its test opens the configured file
  read-only and runs ``SELECT 1``;
* the built-in probes named in ``adapter`` (see ``connector_declared_adapters``): HTTP/JSON
  services, AWS Signature Version 4 calls, Redis over a socket and FTP. These have
  ``driver=None`` and become ready only after their real call succeeds.

Only a real successful call can make any of them ready.
"""

from __future__ import annotations

from typing import Any

# name, label, category, driver module (None = plain HTTP/SDK-free), env names, adapter id
_RAW: tuple[tuple[str, str, str, str | None, tuple[str, ...], str | None, str], ...] = (
    ("sqlite", "SQLite file (read-only)", "database", "sqlite3", ("SHOWME_SQLITE_PATH",), "sqlite",
     "A local .db file opened read-only; the test runs SELECT 1."),
    ("postgres", "PostgreSQL", "database", "psycopg", ("SHOWME_POSTGRES_URL",), None,
     "Relational database over the PostgreSQL wire protocol."),
    ("mysql", "MySQL", "database", "pymysql", ("SHOWME_MYSQL_URL",), None, "MySQL server."),
    ("mariadb", "MariaDB", "database", "pymysql", ("SHOWME_MARIADB_URL",), None, "MariaDB server."),
    ("mssql", "Microsoft SQL Server", "database", "pyodbc", ("SHOWME_MSSQL_URL",), None, "SQL Server over ODBC."),
    ("oracle", "Oracle Database", "database", "oracledb", ("SHOWME_ORACLE_URL",), None, "Oracle Database."),
    ("snowflake", "Snowflake", "database", "snowflake.connector", ("SHOWME_SNOWFLAKE_ACCOUNT",), None,
     "Snowflake warehouse."),
    ("bigquery", "Google BigQuery", "database", "google.cloud.bigquery", ("GOOGLE_APPLICATION_CREDENTIALS",), None,
     "BigQuery datasets; needs a service-account file."),
    ("duckdb", "DuckDB file", "database", "duckdb", ("SHOWME_DUCKDB_PATH",), None,
     "Local DuckDB analytics file."),
    ("clickhouse", "ClickHouse", "database", None, ("SHOWME_CLICKHOUSE_URL",), "clickhouse",
     "ClickHouse analytics server."),
    ("redshift", "Amazon Redshift", "database", "redshift_connector", ("SHOWME_REDSHIFT_URL",), None,
     "Redshift cluster."),
    ("s3", "Amazon S3", "cloud_storage", None, ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"), "s3",
     "S3 buckets and objects."),
    ("gcs", "Google Cloud Storage", "cloud_storage", "google.cloud.storage", ("GOOGLE_APPLICATION_CREDENTIALS",), None,
     "GCS buckets and objects."),
    ("azure_blob", "Azure Blob Storage", "cloud_storage", "azure.storage.blob", ("AZURE_STORAGE_CONNECTION_STRING",),
     None, "Azure storage containers."),
    ("dropbox", "Dropbox", "cloud_storage", None, ("DROPBOX_ACCESS_TOKEN",), "dropbox", "Dropbox files."),
    ("google_drive", "Google Drive", "cloud_storage", "googleapiclient", ("GOOGLE_DRIVE_TOKEN_FILE",), None,
     "Google Drive files."),
    ("onedrive", "Microsoft OneDrive", "cloud_storage", None, ("ONEDRIVE_ACCESS_TOKEN",), "onedrive",
     "OneDrive files over Microsoft Graph."),
    ("box", "Box", "cloud_storage", None, ("BOX_ACCESS_TOKEN",), "box", "Box files."),
    ("backblaze_b2", "Backblaze B2", "cloud_storage", "b2sdk", ("B2_KEY_ID", "B2_APPLICATION_KEY"), None,
     "Backblaze B2 buckets."),
    ("minio", "MinIO", "cloud_storage", None, ("SHOWME_MINIO_ENDPOINT", "SHOWME_MINIO_ACCESS_KEY_ID", "SHOWME_MINIO_SECRET_ACCESS_KEY"), "minio",
     "Self-hosted S3-compatible storage."),
    ("mongodb", "MongoDB", "nosql", "pymongo", ("SHOWME_MONGODB_URL",), None, "Document database."),
    ("redis", "Redis", "nosql", None, ("SHOWME_REDIS_URL",), "redis", "Key-value store."),
    ("elasticsearch", "Elasticsearch", "nosql", None, ("SHOWME_ELASTICSEARCH_URL",), "elasticsearch",
     "Search and analytics engine."),
    ("opensearch", "OpenSearch", "nosql", None, ("SHOWME_OPENSEARCH_URL",), "opensearch",
     "OpenSearch cluster."),
    ("dynamodb", "Amazon DynamoDB", "nosql", None, ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"), "dynamodb",
     "DynamoDB tables."),
    ("cassandra", "Apache Cassandra", "nosql", "cassandra", ("SHOWME_CASSANDRA_CONTACT_POINTS",), None,
     "Wide-column store."),
    ("couchdb", "CouchDB", "nosql", None, ("SHOWME_COUCHDB_URL",), "couchdb", "Document store over HTTP."),
    ("firestore", "Google Firestore", "nosql", "google.cloud.firestore", ("GOOGLE_APPLICATION_CREDENTIALS",), None,
     "Firestore collections."),
    ("neo4j", "Neo4j", "nosql", None, ("SHOWME_NEO4J_URL",), "neo4j", "Graph database."),
    ("kafka", "Apache Kafka", "streaming", "kafka", ("SHOWME_KAFKA_BOOTSTRAP",), None,
     "Kafka topics."),
    ("kinesis", "Amazon Kinesis", "streaming", "boto3", ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"), None,
     "Kinesis data streams."),
    ("rabbitmq", "RabbitMQ", "streaming", "pika", ("SHOWME_RABBITMQ_URL",), None, "AMQP queues."),
    ("mqtt", "MQTT broker", "streaming", "paho.mqtt", ("SHOWME_MQTT_BROKER",), None, "MQTT topics."),
    ("pubsub", "Google Pub/Sub", "streaming", "google.cloud.pubsub", ("GOOGLE_APPLICATION_CREDENTIALS",), None,
     "Pub/Sub subscriptions."),
    ("cockroachdb", "CockroachDB", "database", "psycopg", ("SHOWME_COCKROACH_URL",), None,
     "Distributed SQL over the PostgreSQL wire protocol."),
    ("tidb", "TiDB", "database", "pymysql", ("SHOWME_TIDB_URL",), None, "MySQL-compatible distributed SQL."),
    ("timescaledb", "TimescaleDB", "database", "psycopg", ("SHOWME_TIMESCALE_URL",), None,
     "PostgreSQL time-series extension."),
    ("supabase", "Supabase Postgres", "database", "psycopg", ("SHOWME_SUPABASE_DB_URL",), None,
     "Supabase hosted PostgreSQL."),
    ("questdb", "QuestDB", "database", "psycopg", ("SHOWME_QUESTDB_URL",), None,
     "Time-series database over the PostgreSQL wire protocol."),
    ("db2", "IBM Db2", "database", "ibm_db", ("SHOWME_DB2_URL",), None, "IBM Db2 database."),
    ("wasabi", "Wasabi", "cloud_storage", None, ("SHOWME_WASABI_ENDPOINT", "SHOWME_WASABI_ACCESS_KEY_ID", "SHOWME_WASABI_SECRET_ACCESS_KEY"), "wasabi",
     "S3-compatible object storage."),
    ("cloudflare_r2", "Cloudflare R2", "cloud_storage", None, ("SHOWME_R2_ENDPOINT", "SHOWME_R2_ACCESS_KEY_ID", "SHOWME_R2_SECRET_ACCESS_KEY"), "cloudflare_r2",
     "S3-compatible object storage without egress fees."),
    ("sftp", "SFTP server", "cloud_storage", "paramiko", ("SHOWME_SFTP_HOST",), None,
     "Files over SSH file transfer."),
    ("ftp", "FTP server", "cloud_storage", None, ("SHOWME_FTP_HOST",), "ftp",
     "Files over FTP (standard library client)."),
    ("smb", "SMB network share", "cloud_storage", "smbprotocol", ("SHOWME_SMB_SHARE",), None,
     "Windows and NAS file shares."),
    ("alibaba_oss", "Alibaba Cloud OSS", "cloud_storage", "oss2", ("SHOWME_OSS_ENDPOINT",), None,
     "Alibaba Cloud object storage."),
    ("couchbase", "Couchbase", "nosql", "couchbase", ("SHOWME_COUCHBASE_URL",), None,
     "Document and key-value database."),
    ("influxdb", "InfluxDB", "nosql", None, ("SHOWME_INFLUXDB_URL",), "influxdb",
     "Time-series database."),
    ("arangodb", "ArangoDB", "nosql", None, ("SHOWME_ARANGO_URL",), "arangodb",
     "Multi-model graph and document database."),
    ("nats", "NATS", "streaming", "nats", ("SHOWME_NATS_URL",), None, "NATS messaging."),
    ("sqs", "Amazon SQS", "streaming", "boto3", ("AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"), None,
     "SQS message queues."),
    ("azure_eventhubs", "Azure Event Hubs", "streaming", "azure.eventhub", ("SHOWME_EVENTHUB_CONNECTION",), None,
     "Azure event streaming."),
)


def _spec(row: tuple[str, str, str, str | None, tuple[str, ...], str | None, str]) -> dict[str, Any]:
    name, label, category, driver, env, adapter, doc = row
    return {"name": name, "label": label, "category": category, "driver": driver,
            "env": list(env), "adapter": adapter, "doc": doc}


DECLARED: tuple[dict[str, Any], ...] = tuple(_spec(r) for r in _RAW)

_BY_NAME = {spec["name"]: spec for spec in DECLARED}


def spec_for(name: str) -> dict[str, Any] | None:
    return _BY_NAME.get(name)


__all__ = ["DECLARED", "spec_for"]
