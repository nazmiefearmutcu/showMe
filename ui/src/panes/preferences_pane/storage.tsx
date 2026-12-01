/**
 * Storage: where the disk space goes, clearing caches and old logs, and a
 * read-only SQL console over the app's databases. Clearing asks first. The
 * runtime and state folders (alerts, watchlists, credentials) are shown but
 * cannot be cleared here.
 */
import { useEffect, useState } from "react";
import { Card, CardBody, CardHeader, ConfirmDialog } from "@/design-system";
import {
  clearStorage,
  fetchStorageUsage,
  formatBytes,
  runStorageSql,
  type SqlResult,
  type StorageUsage,
} from "@/lib/storage-api";

const DEFAULT_QUERY = "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name";

const FOLDER_LABELS: Record<string, string> = {
  cache: "Cache",
  logs: "Logs",
  runtime: "Alerts and runtime state",
  state: "Watchlists, notes and saved state",
};

export function StorageSection() {
  const [usage, setUsage] = useState<StorageUsage | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: "ok" | "fail"; text: string } | null>(null);
  const [confirm, setConfirm] = useState<"cache" | "logs" | null>(null);
  const [busy, setBusy] = useState(false);
  const [database, setDatabase] = useState("");
  const [query, setQuery] = useState(DEFAULT_QUERY);
  const [result, setResult] = useState<SqlResult | null>(null);
  const [sqlError, setSqlError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);

  const load = () =>
    fetchStorageUsage()
      .then((u) => {
        setUsage(u);
        setLoadError(null);
        setDatabase((cur) => cur || u.databases[0]?.path || "");
      })
      .catch(() =>
        setLoadError("The sidecar is not reachable, so storage cannot be measured."),
      );

  useEffect(() => {
    void load();
    // load is stable for this mount; it only needs to run once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const doClear = async (category: "cache" | "logs") => {
    setBusy(true);
    try {
      const r = await clearStorage(category);
      setNotice({
        tone: "ok",
        text: `${category === "cache" ? "Cache" : "Old logs"} cleared: ${r.removed_files} file${r.removed_files === 1 ? "" : "s"}, ${formatBytes(r.freed_bytes)} freed.`,
      });
      await load();
    } catch (err) {
      setNotice({
        tone: "fail",
        text: `Not cleared: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setBusy(false);
      setConfirm(null);
    }
  };

  const runSql = async () => {
    setRunning(true);
    setSqlError(null);
    try {
      setResult(await runStorageSql(database, query));
    } catch (err) {
      setResult(null);
      setSqlError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  };

  if (loadError) {
    return (
      <Card>
        <CardHeader>Storage</CardHeader>
        <CardBody>
          <div role="alert">{loadError}</div>
        </CardBody>
      </Card>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <Card>
        <CardHeader>Disk usage</CardHeader>
        <CardBody>
          {!usage ? (
            <span className="u-text-mute">Measuring…</span>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <table style={{ width: "100%", borderCollapse: "collapse" }}>
                <thead>
                  <tr className="u-text-mute" style={{ textAlign: "left" }}>
                    <th scope="col" style={{ fontWeight: 500 }}>
                      Folder
                    </th>
                    <th scope="col" style={{ fontWeight: 500, textAlign: "right" }}>
                      Size
                    </th>
                    <th scope="col" style={{ fontWeight: 500, textAlign: "right" }}>
                      Files
                    </th>
                    <th scope="col" style={{ fontWeight: 500 }}>
                      <span className="u-text-mute">Action</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {Object.entries(usage.folders).map(([name, f]) => (
                    <tr key={name} data-testid={`storage-row-${name}`}>
                      <td style={{ padding: "4px 0" }}>{FOLDER_LABELS[name] ?? name}</td>
                      <td
                        style={{ textAlign: "right", fontVariantNumeric: "tabular-nums" }}
                      >
                        {formatBytes(f.bytes)}
                      </td>
                      <td
                        style={{ textAlign: "right", fontVariantNumeric: "tabular-nums" }}
                      >
                        {f.files}
                      </td>
                      <td>
                        {f.clearable && (name === "cache" || name === "logs") ? (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => setConfirm(name)}
                          >
                            Clear {name === "cache" ? "cache" : "old logs"}
                          </button>
                        ) : (
                          <span className="u-text-mute">Kept</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="u-text-mute" style={{ fontSize: "var(--font-size-sm)" }}>
                Total {formatBytes(usage.total_bytes)} · measured {usage.as_of} ·{" "}
                {usage.note}
              </div>
            </div>
          )}
          {notice && (
            <div
              role={notice.tone === "fail" ? "alert" : "status"}
              style={{
                marginTop: 8,
                color: notice.tone === "fail" ? "var(--negative)" : "var(--positive)",
              }}
            >
              {notice.text}
            </div>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader>SQL console (read-only)</CardHeader>
        <CardBody>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <span>Database</span>
              <select
                aria-label="Database"
                value={database}
                onChange={(e) => setDatabase(e.target.value)}
              >
                {(usage?.databases ?? []).map((d) => (
                  <option key={d.path} value={d.path}>
                    {d.path} ({formatBytes(d.bytes)})
                  </option>
                ))}
              </select>
            </label>
            {usage && usage.databases.length === 0 && (
              <span className="u-text-mute">No databases found in the app folder yet.</span>
            )}
            <textarea
              aria-label="SQL query"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              rows={3}
              spellCheck={false}
              style={{ fontFamily: "var(--font-mono, monospace)", width: "100%" }}
            />
            <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <button
                type="button"
                onClick={runSql}
                disabled={running || !database || !query.trim()}
              >
                Run query
              </button>
              <span className="u-text-mute" style={{ fontSize: "var(--font-size-sm)" }}>
                One SELECT at a time. Results stop at 500 rows.
              </span>
            </div>
            {sqlError && (
              <div role="alert" style={{ color: "var(--negative)" }}>
                {sqlError}
              </div>
            )}
            {result && (
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <div className="u-text-mute" style={{ fontSize: "var(--font-size-sm)" }}>
                  {result.row_count} row{result.row_count === 1 ? "" : "s"} ·{" "}
                  {result.elapsed_ms} ms · read-only
                  {result.truncated ? ` · showing the first ${result.max_rows}` : ""}
                </div>
                <div style={{ overflow: "auto", maxHeight: 280 }}>
                  <table
                    style={{
                      borderCollapse: "collapse",
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    <thead>
                      <tr>
                        {result.columns.map((c) => (
                          <th
                            key={c}
                            scope="col"
                            style={{
                              textAlign: "left",
                              padding: "2px 8px",
                              fontWeight: 500,
                            }}
                          >
                            {c}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {result.rows.map((row, i) => (
                        <tr key={i}>
                          {row.map((cell, j) => (
                            <td
                              key={j}
                              style={{
                                padding: "2px 8px",
                                textAlign: typeof cell === "number" ? "right" : "left",
                              }}
                            >
                              {cell === null ? (
                                <span className="u-text-mute">NULL</span>
                              ) : (
                                String(cell)
                              )}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        </CardBody>
      </Card>

      <ConfirmDialog
        open={confirm !== null}
        title={confirm === "cache" ? "Clear the cache?" : "Clear old log files?"}
        body={
          confirm === "cache"
            ? "Cached market data and chart history are removed and fetched again when needed. This cannot be undone."
            : "Rotated and crash logs are deleted. The current log file is kept. This cannot be undone."
        }
        confirmLabel="Clear"
        destructive
        busy={busy}
        onConfirm={() => confirm && doClear(confirm)}
        onCancel={() => setConfirm(null)}
      />
    </div>
  );
}
