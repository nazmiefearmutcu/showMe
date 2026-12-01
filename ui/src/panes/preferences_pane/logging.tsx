/**
 * Logging settings: one global level, per-logger overrides, and JSON or text
 * lines. Saving applies to the running sidecar at once. The log folder and the
 * size of the current file are shown so the user can find them.
 */
import { useEffect, useState } from "react";
import { Card, CardBody, CardHeader } from "@/design-system";
import {
  fetchLoggingStatus,
  isValidLoggerName,
  LOG_LEVELS,
  saveLoggingSettings,
  type LogLevel,
  type LoggingSettings,
  type LoggingStatus,
} from "@/lib/logging-settings-api";

interface OverrideRow {
  key: number;
  name: string;
  level: LogLevel;
}

export function LoggingSection() {
  const [status, setStatus] = useState<LoggingStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [level, setLevel] = useState<LogLevel>("info");
  const [json, setJson] = useState(false);
  const [rows, setRows] = useState<OverrideRow[]>([]);
  const [nextKey, setNextKey] = useState(1);
  const [message, setMessage] = useState<{ tone: "ok" | "fail"; text: string } | null>(
    null,
  );
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetchLoggingStatus()
      .then((st) => {
        if (cancelled) return;
        setStatus(st);
        setLevel(st.settings.level);
        setJson(st.settings.json);
        const loaded = Object.entries(st.settings.tags).map(([name, lvl], i) => ({
          key: i + 1,
          name,
          level: lvl,
        }));
        setRows(loaded);
        setNextKey(loaded.length + 1);
      })
      .catch(() => {
        if (!cancelled) {
          setLoadError("The sidecar is not reachable, so logging settings are not loaded.");
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const names = rows.map((r) => r.name.trim()).filter((n) => n !== "");
  const invalid = names.some((n) => !isValidLoggerName(n));
  const duplicate = new Set(names).size !== names.length;

  const save = async () => {
    const tags: Record<string, LogLevel> = {};
    for (const r of rows) {
      const name = r.name.trim();
      if (name) tags[name] = r.level;
    }
    const body: LoggingSettings = { level, tags, json };
    setSaving(true);
    setMessage(null);
    try {
      const st = await saveLoggingSettings(body);
      setStatus(st);
      setMessage({ tone: "ok", text: "Saved and applied to the running sidecar." });
    } catch (err) {
      setMessage({
        tone: "fail",
        text: `Not saved: ${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setSaving(false);
    }
  };

  if (loadError) {
    return (
      <Card>
        <CardHeader>Logging</CardHeader>
        <CardBody>
          <div role="alert">{loadError}</div>
        </CardBody>
      </Card>
    );
  }

  return (
    <Card>
      <CardHeader>Logging</CardHeader>
      <CardBody>
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <span>Global level</span>
            <select
              aria-label="Global log level"
              value={level}
              onChange={(e) => setLevel(e.target.value as LogLevel)}
              style={{ fontVariantNumeric: "tabular-nums" }}
            >
              {LOG_LEVELS.map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
            </select>
          </label>

          <fieldset
            style={{
              border: 0,
              padding: 0,
              margin: 0,
              display: "flex",
              flexDirection: "column",
              gap: 6,
            }}
          >
            <legend className="u-text-mute">Per-logger levels</legend>
            {rows.length === 0 && (
              <span className="u-text-mute">
                No overrides: every logger uses the global level.
              </span>
            )}
            {rows.map((r) => {
              const name = r.name.trim();
              const bad = name !== "" && !isValidLoggerName(name);
              return (
                <div key={r.key} style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <input
                    aria-label={`Logger name ${r.key}`}
                    placeholder="showme.mis"
                    value={r.name}
                    aria-invalid={bad || undefined}
                    onChange={(e) =>
                      setRows((cur) =>
                        cur.map((x) =>
                          x.key === r.key ? { ...x, name: e.target.value } : x,
                        ),
                      )
                    }
                    style={{
                      flex: 1,
                      minWidth: 0,
                      fontFamily: "var(--font-mono, monospace)",
                    }}
                  />
                  <select
                    aria-label={`Level for logger ${r.key}`}
                    value={r.level}
                    onChange={(e) =>
                      setRows((cur) =>
                        cur.map((x) =>
                          x.key === r.key ? { ...x, level: e.target.value as LogLevel } : x,
                        ),
                      )
                    }
                  >
                    {LOG_LEVELS.map((l) => (
                      <option key={l} value={l}>
                        {l}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    aria-label={`Remove override ${r.key}`}
                    onClick={() => setRows((cur) => cur.filter((x) => x.key !== r.key))}
                  >
                    Remove
                  </button>
                </div>
              );
            })}
            <div>
              <button
                type="button"
                onClick={() => {
                  setRows((cur) => [...cur, { key: nextKey, name: "", level: "debug" }]);
                  setNextKey((k) => k + 1);
                }}
              >
                Add override
              </button>
            </div>
            {invalid && (
              <span role="alert" style={{ color: "var(--negative)" }}>
                Logger names use lower-case letters, digits, underscores and dots.
              </span>
            )}
            {duplicate && (
              <span role="alert" style={{ color: "var(--negative)" }}>
                Each logger name can appear once.
              </span>
            )}
          </fieldset>

          <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <input
              type="checkbox"
              checked={json}
              onChange={(e) => setJson(e.target.checked)}
            />
            <span>Write JSON lines (for log shippers)</span>
          </label>

          <div className="u-text-mute" style={{ fontSize: "var(--font-size-sm)" }}>
            <div>
              Log folder: <code>{status?.log_dir ?? "not available"}</code>
            </div>
            <div>
              Current file:{" "}
              {status?.current_file_bytes != null
                ? `${status.current_file_bytes} bytes`
                : "not written yet"}
            </div>
          </div>

          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <button type="button" onClick={save} disabled={saving || invalid || duplicate}>
              Save and apply
            </button>
            {message && (
              <span
                role={message.tone === "fail" ? "alert" : "status"}
                style={{
                  color: message.tone === "fail" ? "var(--negative)" : "var(--positive)",
                }}
              >
                {message.text}
              </span>
            )}
          </div>
        </div>
      </CardBody>
    </Card>
  );
}
