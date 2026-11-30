/**
 * MCP Servers - external MCP servers and showMe's own MCP export.
 *
 * Four sections share one pane: Servers (status lamps, start, stop, restart,
 * add, remove, live logs), Tools (enable matrix with search and bulk actions),
 * Test call (a form generated from the tool's input schema) and Export (which
 * showMe functions MCP clients may call, plus one-click client snippets).
 *
 * Status and logs update on a pane-owned timer that runs only while the pane is
 * visible. Nothing here starts a server or calls a tool without a click.
 * Secrets: environment values and header values are never shown back; the
 * server list shows only their names.
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import {
  ConfirmDialog,
  Empty,
  LogStream,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  Tabs,
  copyTextToClipboard,
  type LogEntry,
} from "@/design-system";
import { usePaneIsVisible } from "@/lib/pane-visibility";
import {
  EMPTY_DRAFT,
  buildToolArguments,
  draftToBody,
  errorMessage,
  filterTools,
  mcpApi,
  schemaFields,
  statusLabel,
  statusTone,
  validateServerDraft,
  type McpCallResult,
  type McpActivityPayload,
  type McpActivityRow,
  type McpExportClient,
  type McpExportConfig,
  type McpExportStatus,
  type McpFormValues,
  type McpLogLine,
  type McpSchemaField,
  type McpServer,
  type McpServerDraft,
  type McpToolList,
  type McpToolRow,
  type McpTransport,
} from "@/lib/mcp";
import {
  MCP_CATALOG,
  catalogCommandPreview,
  catalogEntryById,
  catalogToDraft,
} from "@/lib/mcp-catalog";
import { AllServersTools } from "./MCP-all-tools";
import type { FunctionPaneProps } from "./registry-types";
import "./MCP.css";

type Section = "servers" | "tools" | "call" | "export";
type ToolScope = "server" | "all";

const SECTION_ITEMS: Array<{ id: Section; label: string }> = [
  { id: "servers", label: "Servers" },
  { id: "tools", label: "Tools" },
  { id: "call", label: "Test call" },
  { id: "export", label: "Export" },
];

const STATUS_POLL_MS = 5_000;
const LOG_POLL_MS = 2_000;
const ACTIVITY_POLL_MS = 3_000;
const RESULT_PAGE_CHARS = 20_000;
const ACTIONS = {
  start: mcpApi.startServer,
  stop: mcpApi.stopServer,
  restart: mcpApi.restartServer,
} as const;
type ServerAction = keyof typeof ACTIONS;

function clockLabel(iso: string | null): string {
  if (!iso) return "not yet";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "not yet" : date.toLocaleTimeString();
}

function Field({
  id,
  label,
  hint,
  children,
}: {
  id: string;
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="mcp-field">
      <label htmlFor={id} className="mcp-field__label">
        {label}
      </label>
      {children}
      {hint ? <span className="mcp-field__hint">{hint}</span> : null}
    </div>
  );
}

/* ------------------------------------------------------------------ Servers */

function ServerList({
  servers,
  activeId,
  onSelect,
}: {
  servers: McpServer[];
  activeId: string | null;
  onSelect: (id: string) => void;
}) {
  return (
    <ul className="mcp-list" aria-label="MCP servers">
      {servers.map((server) => {
        const status = server.runtime.status;
        return (
          <li className="mcp-list__item" key={server.id}>
            <button
              type="button"
              className="mcp-row"
              aria-pressed={server.id === activeId}
              onClick={() => onSelect(server.id)}
            >
              <span
                className="mcp-lamp"
                data-tone={statusTone(status)}
                aria-hidden="true"
              />
              <span className="mcp-name">{server.name}</span>
              <span className="mcp-meta">{statusLabel(status)}</span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function ServerDetail({
  server,
  pending,
  onAction,
  onRemove,
  logs,
  logsError,
}: {
  server: McpServer;
  pending: ServerAction | null;
  onAction: (action: ServerAction) => void;
  onRemove: () => void;
  logs: McpLogLine[];
  logsError: string | null;
}) {
  const status = server.runtime.status;
  const canStart = status === "stopped" || status === "error";
  const canStop = status === "running" || status === "starting";
  const canRestart = status === "running" || status === "error";
  const entries: LogEntry[] = logs.map((row) => ({
    ts: row.at,
    level: row.stream === "stderr" || row.stream === "error" ? "error" : "info",
    message: row.line,
    source: row.stream,
  }));
  const target =
    server.transport === "stdio" ? [server.command, ...server.args].join(" ") : server.url;

  return (
    <section className="mcp-card" aria-label={`Server ${server.name}`}>
      <div className="mcp-actions">
        <h3>{server.name}</h3>
        <Pill tone="neutral" variant="soft" withDot={false}>
          {server.transport === "stdio" ? "Local stdio" : "Remote HTTP"}
        </Pill>
        <Pill tone={statusTone(status)} variant="soft">
          {statusLabel(status)}
        </Pill>
      </div>
      <p className="mcp-mono" aria-label="Launch target">
        {target || "No target set"}
      </p>
      {server.env_keys.length > 0 ? (
        <p className="mcp-note">
          Environment names: {server.env_keys.join(", ")}. Values are stored in the OS keychain
          and never shown.
        </p>
      ) : null}
      {server.secret_storage === "file_pending_keychain" ? (
        <p className="mcp-note" role="status">
          The OS keychain has not accepted this server&apos;s values yet, so they are still in
          the registry file. Save the server again to move them.
        </p>
      ) : null}
      <p className="mcp-note">
        Tools:{" "}
        {server.runtime.tool_count == null ? "not loaded" : server.runtime.tool_count}. Log
        lines held: {server.runtime.log_lines}. Status read at{" "}
        {clockLabel(server.runtime.as_of)}.
      </p>
      {server.runtime.last_error ? (
        <p className="mcp-error" role="alert">
          {server.runtime.last_error}
        </p>
      ) : null}
      <div className="mcp-actions">
        <button
          type="button"
          className="mcp-btn mcp-btn--primary"
          disabled={!canStart || pending !== null}
          onClick={() => onAction("start")}
        >
          Start
        </button>
        <button
          type="button"
          className="mcp-btn"
          disabled={!canStop || pending !== null}
          onClick={() => onAction("stop")}
        >
          Stop
        </button>
        <button
          type="button"
          className="mcp-btn"
          disabled={!canRestart || pending !== null}
          onClick={() => onAction("restart")}
        >
          Restart
        </button>
        <button
          type="button"
          className="mcp-btn mcp-btn--danger"
          onClick={onRemove}
          disabled={pending !== null}
        >
          Remove
        </button>
      </div>
      <div>
        <h3>Live log</h3>
        {logsError ? (
          <p className="mcp-error" role="alert">
            {logsError}
          </p>
        ) : entries.length === 0 ? (
          <p className="mcp-note">
            No output yet. Lines appear here while the server runs.
          </p>
        ) : (
          <LogStream entries={entries} maxHeight={220} />
        )}
      </div>
    </section>
  );
}

function AddServerForm({
  onCreated,
  onCancel,
}: {
  onCreated: (server: McpServer) => void;
  onCancel: () => void;
}) {
  const baseId = useId();
  const [draft, setDraft] = useState<McpServerDraft>(EMPTY_DRAFT);
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [catalogId, setCatalogId] = useState("");
  const [reviewed, setReviewed] = useState(false);
  const catalogEntry = catalogEntryById(catalogId);

  const set = <K extends keyof McpServerDraft>(key: K, value: McpServerDraft[K]) =>
    setDraft((prev) => ({ ...prev, [key]: value }));

  // Picking a catalog entry only pre-fills the draft; the command must be confirmed before saving.
  const pickCatalog = (value: string) => {
    const entry = catalogEntryById(value);
    setCatalogId(value);
    setReviewed(false);
    setErrors([]);
    setDraft(entry ? catalogToDraft(entry) : EMPTY_DRAFT);
  };

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const problems = validateServerDraft(draft);
    if (catalogEntry && /<[^>\n]+>/.test(draft.argsText)) {
      // A catalog placeholder such as <folder you allow> must be replaced, never saved literally.
      problems.push("Replace each <...> placeholder in the arguments with a real value before adding this server.");
    }
    if (catalogEntry && !reviewed) {
      problems.push("Confirm that you have read the command before adding this server.");
    }
    setErrors(problems);
    if (problems.length > 0 || busy) return;
    setBusy(true);
    try {
      const created = await mcpApi.createServer(draftToBody(draft));
      onCreated(created);
    } catch (err) {
      setErrors([errorMessage(err)]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="mcp-card" onSubmit={onSubmit} aria-label="Add MCP server" noValidate>
      <h3>Add server</h3>
      <p className="mcp-note">
        Start a local program (stdio) or connect to a remote MCP endpoint (HTTP). Nothing
        runs until you press Start. Environment and header values are saved in the OS keychain
        (Windows Credential Manager, macOS Keychain or Secret Service); only their names are
        displayed.
      </p>
      <Field id={`${baseId}-catalog`} label="Start from a known server (optional)">
        <select
          id={`${baseId}-catalog`}
          className="mcp-input"
          value={catalogId}
          onChange={(e) => pickCatalog(e.target.value)}
        >
          <option value="">Blank form</option>
          {MCP_CATALOG.map((entry) => (
            <option key={entry.id} value={entry.id}>
              {entry.name}: {entry.summary}
            </option>
          ))}
        </select>
      </Field>
      {catalogEntry ? (
        <div className="mcp-note" data-testid="mcp-catalog-review">
          <p>{catalogEntry.installNote}</p>
          <p>
            Command to save: <code>{catalogCommandPreview(catalogEntry)}</code>
          </p>
          <p>Source: {catalogEntry.sourceUrl}</p>
          {catalogEntry.canWrite ? (
            <p>
              This server can change files or data. Tools with write-like names start disabled;
              review the others in the Tools tab before enabling them.
            </p>
          ) : null}
          <label className="mcp-check">
            <input
              type="checkbox"
              checked={reviewed}
              onChange={(e) => setReviewed(e.target.checked)}
            />
            I have read this command and trust its source
          </label>
        </div>
      ) : null}
      <div className="mcp-grid-2">
        <Field id={`${baseId}-name`} label="Name">
          <input
            id={`${baseId}-name`}
            className="mcp-input"
            value={draft.name}
            maxLength={64}
            onChange={(e) => set("name", e.target.value)}
          />
        </Field>
        <Field id={`${baseId}-transport`} label="Transport">
          <select
            id={`${baseId}-transport`}
            className="mcp-select"
            value={draft.transport}
            onChange={(e) => set("transport", e.target.value as McpTransport)}
          >
            <option value="stdio">Local program (stdio)</option>
            <option value="http">Remote URL (HTTP)</option>
          </select>
        </Field>
      </div>
      {draft.transport === "stdio" ? (
        <div className="mcp-grid-2">
          <Field
            id={`${baseId}-command`}
            label="Command"
            hint="The executable, for example npx or python."
          >
            <input
              id={`${baseId}-command`}
              className="mcp-input"
              value={draft.command}
              onChange={(e) => set("command", e.target.value)}
            />
          </Field>
          <Field id={`${baseId}-args`} label="Arguments" hint="One argument per line.">
            <textarea
              id={`${baseId}-args`}
              className="mcp-textarea"
              value={draft.argsText}
              onChange={(e) => set("argsText", e.target.value)}
            />
          </Field>
        </div>
      ) : (
        <div className="mcp-grid-2">
          <Field
            id={`${baseId}-url`}
            label="URL"
            hint="Must start with http:// or https://."
          >
            <input
              id={`${baseId}-url`}
              className="mcp-input"
              value={draft.url}
              onChange={(e) => set("url", e.target.value)}
            />
          </Field>
          <Field
            id={`${baseId}-headers`}
            label="Headers"
            hint="One per line as Name: value."
          >
            <textarea
              id={`${baseId}-headers`}
              className="mcp-textarea"
              value={draft.headersText}
              onChange={(e) => set("headersText", e.target.value)}
            />
          </Field>
        </div>
      )}
      <Field id={`${baseId}-env`} label="Environment" hint="One per line as NAME=value.">
        <textarea
          id={`${baseId}-env`}
          className="mcp-textarea"
          value={draft.envText}
          onChange={(e) => set("envText", e.target.value)}
        />
      </Field>
      <label className="mcp-check">
        <input
          type="checkbox"
          checked={draft.autoStart}
          onChange={(e) => set("autoStart", e.target.checked)}
        />
        Start automatically when showMe opens
      </label>
      {errors.length > 0 ? (
        <ul className="mcp-error" role="alert">
          {errors.map((message) => (
            <li key={message}>{message}</li>
          ))}
        </ul>
      ) : null}
      <div className="mcp-actions">
        <button type="submit" className="mcp-btn mcp-btn--primary" disabled={busy}>
          Add server
        </button>
        <button type="button" className="mcp-btn" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}

/* -------------------------------------------------------------------- Tools */

function ToolsMatrix({
  serverName,
  data,
  query,
  onQuery,
  onToggle,
  onBulk,
  error,
}: {
  serverName: string;
  data: McpToolList;
  query: string;
  onQuery: (value: string) => void;
  onToggle: (tool: McpToolRow, enabled: boolean) => void;
  onBulk: (enabled: boolean, rows: McpToolRow[]) => void;
  error: string | null;
}) {
  const shown = useMemo(() => filterTools(data.tools, query), [data.tools, query]);
  const enabledCount = data.tools.filter((tool) => tool.enabled).length;
  const baseId = useId();
  return (
    <div className="mcp-card">
      <div className="mcp-actions">
        <label htmlFor={`${baseId}-search`} className="mcp-field__label">
          Search {serverName} tools
        </label>
        <input
          id={`${baseId}-search`}
          className="mcp-input"
          type="search"
          placeholder="Name or description"
          value={query}
          onChange={(e) => onQuery(e.target.value)}
        />
        <button
          type="button"
          className="mcp-btn"
          disabled={shown.length === 0}
          onClick={() => onBulk(true, shown)}
        >
          Enable shown
        </button>
        <button
          type="button"
          className="mcp-btn"
          disabled={shown.length === 0}
          onClick={() => onBulk(false, shown)}
        >
          Disable shown
        </button>
      </div>
      <p className="mcp-note" aria-live="polite">
        {enabledCount} of {data.count} tools enabled. Tools with write-like names (write,
        delete, send, order, set) start disabled. showMe's own functions are managed in the
        Export tab.
      </p>
      {error ? (
        <p className="mcp-error" role="alert">
          {error}
        </p>
      ) : null}
      {shown.length === 0 ? (
        <p className="mcp-empty">No tool matches this search.</p>
      ) : (
        <div className="mcp-scroll">
          <table
            aria-label={`Tools of ${serverName}`}
            style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}
          >
            <thead>
              <tr>
                <th scope="col" style={{ textAlign: "left", width: 56 }}>
                  On
                </th>
                <th scope="col" style={{ textAlign: "left" }}>
                  Tool
                </th>
                <th scope="col" style={{ textAlign: "left" }}>
                  Description
                </th>
              </tr>
            </thead>
            <tbody>
              {shown.map((tool) => (
                <tr key={tool.name} style={{ borderTop: "1px solid var(--border-subtle)" }}>
                  <td style={{ padding: "6px 4px" }}>
                    <input
                      type="checkbox"
                      checked={tool.enabled}
                      aria-label={`Enable ${tool.name}`}
                      onChange={(e) => onToggle(tool, e.target.checked)}
                    />
                  </td>
                  <td style={{ padding: "6px 4px", verticalAlign: "top" }}>
                    <span className="mcp-tool-name">{tool.name}</span>{" "}
                    {tool.write_like ? (
                      <Pill tone="warn" variant="soft" withDot={false}>
                        write-like
                      </Pill>
                    ) : null}
                  </td>
                  <td style={{ padding: "6px 4px", color: "var(--text-mute)" }}>
                    {tool.description || "No description."}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/* ----------------------------------------------------------------- Test call */

function initialValues(fields: McpSchemaField[]): McpFormValues {
  const values: McpFormValues = {};
  for (const field of fields) {
    if (field.kind === "boolean") values[field.name] = field.defaultValue === true;
    else if (field.defaultValue != null && typeof field.defaultValue !== "object")
      values[field.name] = String(field.defaultValue);
    else values[field.name] = "";
  }
  return values;
}

function FieldInput({
  id,
  field,
  value,
  onChange,
}: {
  id: string;
  field: McpSchemaField;
  value: string | boolean;
  onChange: (value: string | boolean) => void;
}) {
  if (field.kind === "boolean") {
    return (
      <label className="mcp-check" htmlFor={id}>
        <input
          id={id}
          type="checkbox"
          checked={value === true}
          onChange={(e) => onChange(e.target.checked)}
        />
        {field.description || "Enabled"}
      </label>
    );
  }
  if (field.kind === "enum") {
    return (
      <select
        id={id}
        className="mcp-select"
        value={typeof value === "string" ? value : ""}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">(default)</option>
        {field.options.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
    );
  }
  if (field.kind === "json") {
    return (
      <textarea
        id={id}
        className="mcp-textarea"
        value={typeof value === "string" ? value : ""}
        placeholder="JSON value"
        onChange={(e) => onChange(e.target.value)}
      />
    );
  }
  return (
    <input
      id={id}
      className="mcp-input"
      type={field.kind === "number" || field.kind === "integer" ? "number" : "text"}
      value={typeof value === "string" ? value : ""}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}

function CallPanel({ serverId, tools }: { serverId: string; tools: McpToolRow[] }) {
  const baseId = useId();
  const callable = useMemo(() => tools.filter((row) => row.enabled), [tools]);
  const [picked, setPicked] = useState<string>("");
  const tool = callable.find((row) => row.name === picked) ?? callable[0] ?? null;
  const fields = useMemo(() => schemaFields(tool?.input_schema), [tool]);
  const [values, setValues] = useState<McpFormValues>(() =>
    initialValues(schemaFields(callable[0]?.input_schema)),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<McpCallResult | null>(null);
  // Stored results are read in pages from the start; `loaded` is the text already shown.
  const [loaded, setLoaded] = useState("");
  const [hasMore, setHasMore] = useState(false);

  const chooseTool = (name: string) => {
    const row = callable.find((item) => item.name === name) ?? null;
    setPicked(name);
    setValues(initialValues(schemaFields(row?.input_schema)));
    setResult(null);
    setError(null);
    setLoaded("");
    setHasMore(false);
  };

  const onSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!tool || busy) return;
    const built = buildToolArguments(fields, values);
    if (built.errors.length > 0) {
      setError(built.errors.join(" "));
      return;
    }
    setBusy(true);
    setError(null);
    setLoaded("");
    setHasMore(false);
    try {
      setResult(await mcpApi.call(serverId, tool.name, built.args));
    } catch (err) {
      setResult(null);
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const loadMore = async () => {
    if (!result?.result_id || busy) return;
    setBusy(true);
    try {
      const page = await mcpApi.readResult(
        result.result_id,
        loaded.length,
        RESULT_PAGE_CHARS,
      );
      setLoaded((prev) => prev + page.text);
      setHasMore(page.has_more);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  if (callable.length === 0) {
    return (
      <Empty
        title="No tool is enabled"
        body="Enable a tool in the Tools tab first. Disabled tools cannot be called from here."
      />
    );
  }

  const resultText = result
    ? result.truncated
      ? loaded || result.preview || ""
      : JSON.stringify(result.result, null, 2)
    : "";
  const canLoadMore = Boolean(result?.truncated) && (loaded.length === 0 || hasMore);

  return (
    <div className="mcp-card">
      <form onSubmit={onSubmit} aria-label="Test call" noValidate>
        <div className="mcp-grid-2">
          <Field id={`${baseId}-tool`} label="Tool">
            <select
              id={`${baseId}-tool`}
              className="mcp-select"
              value={tool?.name ?? ""}
              onChange={(e) => chooseTool(e.target.value)}
            >
              {callable.map((row) => (
                <option key={row.name} value={row.name}>
                  {row.name}
                </option>
              ))}
            </select>
          </Field>
          <div className="mcp-field">
            <span className="mcp-field__label">Description</span>
            <span className="mcp-note">{tool?.description || "No description."}</span>
          </div>
        </div>
        {fields.length === 0 ? (
          <p className="mcp-note">This tool takes no arguments.</p>
        ) : (
          <div className="mcp-grid-2">
            {fields.map((field) => {
              const id = `${baseId}-f-${field.name}`;
              return (
                <Field
                  key={field.name}
                  id={id}
                  label={`${field.name}${field.required ? " (required)" : ""}`}
                  hint={field.description || undefined}
                >
                  <FieldInput
                    id={id}
                    field={field}
                    value={values[field.name] ?? ""}
                    onChange={(value) =>
                      setValues((prev) => ({ ...prev, [field.name]: value }))
                    }
                  />
                </Field>
              );
            })}
          </div>
        )}
        <div className="mcp-actions" style={{ marginTop: 10 }}>
          <button
            type="submit"
            className="mcp-btn mcp-btn--primary"
            disabled={busy || !tool}
          >
            Call tool
          </button>
        </div>
      </form>
      {error ? (
        <p className="mcp-error" role="alert">
          {error}
        </p>
      ) : null}
      {result ? (
        <section aria-label="Tool result" aria-live="polite">
          <p className="mcp-note">
            {result.is_error ? "The server reported an error." : "Completed."} Source:{" "}
            {result.source}. Data mode: {result.data_mode}. As of {clockLabel(result.as_of)}
            . {result.bytes.toLocaleString()} bytes.
            {result.truncated ? " The result is large; it is shown in pages." : ""}
          </p>
          <pre className="mcp-mono mcp-scroll" tabIndex={0}>
            {resultText}
          </pre>
          {canLoadMore ? (
            <div className="mcp-actions" style={{ marginTop: 8 }}>
              <button
                type="button"
                className="mcp-btn"
                disabled={busy}
                onClick={() => void loadMore()}
              >
                Load next {RESULT_PAGE_CHARS.toLocaleString()} characters
              </button>
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

/* -------------------------------------------------------------------- Export */

/** Plain wording for one recorded request: a JSON-RPC error names its code. */
function activityResult(row: Pick<McpActivityRow, "ok" | "error_code">): string {
  if (row.ok) return "OK";
  return row.error_code != null ? `Error ${row.error_code}` : "Failed";
}

function AgentActivityPanel({ visible }: { visible: boolean }) {
  const [payload, setPayload] = useState<McpActivityPayload | null>(null);
  const [error, setError] = useState<string | null>(null);

  // A pane-owned timer, on by default while the export section is open: the log is not a
  // useFunction result, and the pane stops asking as soon as it is hidden.
  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    const pull = () =>
      mcpApi
        .exportActivity()
        .then((next) => {
          if (!cancelled) {
            setPayload(next);
            setError(null);
          }
        })
        .catch((err: unknown) => {
          if (!cancelled) setError(errorMessage(err));
        });
    void pull();
    const timer = window.setInterval(() => void pull(), ACTIVITY_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [visible]);

  const rows = payload?.rows ?? [];
  return (
    <section className="mcp-card" aria-label="Agent activity">
      <h3>Agent activity</h3>
      <p className="mcp-note">
        Requests from external agents to this showMe sidecar, newest first, updated every
        few seconds. Kept in memory for this session, up to {payload?.cap ?? 200} requests.
        Tool arguments and tokens are not recorded.
      </p>
      {error ? (
        <p className="mcp-error" role="alert">
          {error}
        </p>
      ) : null}
      {!payload && !error ? <p className="mcp-note">Reading the activity log...</p> : null}
      {payload && rows.length === 0 ? (
        <p className="mcp-note">
          No agent has called this server yet. Requests appear here as soon as one connects.
        </p>
      ) : null}
      {rows.length > 0 ? (
        <div className="mcp-scroll" style={{ maxHeight: 280 }}>
          <table className="mcp-table" aria-label="Agent requests">
            <thead>
              <tr>
                <th scope="col">Time</th>
                <th scope="col">Client</th>
                <th scope="col">Method</th>
                <th scope="col">Tool</th>
                <th scope="col">Result</th>
                <th scope="col" style={{ textAlign: "right" }}>
                  Duration
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => (
                <tr key={`${row.ts}-${index}`}>
                  <td>{clockLabel(row.ts)}</td>
                  <td className="mcp-mono">{row.origin}</td>
                  <td className="mcp-mono">{row.method ?? "—"}</td>
                  <td className="mcp-mono">{row.tool ?? "—"}</td>
                  <td>{activityResult(row)}</td>
                  <td style={{ textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                    {row.duration_ms.toFixed(1)} ms
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {payload ? (
        <p className="mcp-note" aria-live="off">
          As of {clockLabel(payload.as_of)}. {payload.scope}
        </p>
      ) : null}
    </section>
  );
}

function ExportPanel({ visible }: { visible: boolean }) {
  const [status, setStatus] = useState<McpExportStatus | null>(null);
  const [savingCategory, setSavingCategory] = useState(false);
  const [showFunctions, setShowFunctions] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [client, setClient] = useState<McpExportClient>("claude_desktop");
  const [config, setConfig] = useState<McpExportConfig | null>(null);
  const [configError, setConfigError] = useState<string | null>(null);
  const [copyNote, setCopyNote] = useState<string | null>(null);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    mcpApi
      .exportStatus()
      .then((next) => {
        if (!cancelled) setStatus(next);
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(errorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    mcpApi
      .exportConfig(client)
      .then((next) => {
        if (!cancelled) {
          setConfig(next);
          setConfigError(null);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) setConfigError(errorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, [visible, client]);

  const toggleCategory = async (id: string, on: boolean) => {
    // The list sent is built from the last saved status, so one change must finish
    // before the next starts; otherwise a second click would drop the first.
    if (!status || savingCategory) return;
    const current = status.enabled_categories;
    const next = on
      ? [...current.filter((c) => c !== id), id]
      : current.filter((c) => c !== id);
    setError(null);
    setSavingCategory(true);
    try {
      setStatus(await mcpApi.setExportCategories(next));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSavingCategory(false);
    }
  };

  const toggleFunction = async (code: string, exported: boolean) => {
    if (!status || savingCategory) return;
    const current = status.disabled_functions;
    const next = exported
      ? current.filter((c) => c !== code)
      : [...current.filter((c) => c !== code), code];
    setError(null);
    setSavingCategory(true);
    try {
      setStatus(await mcpApi.setExportDisabledFunctions(next));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSavingCategory(false);
    }
  };

  const copy = () => {
    if (!config?.text) return;
    setCopyNote(
      copyTextToClipboard(config.text)
        ? "Copied to the clipboard."
        : "Copy failed. Select the text and copy it.",
    );
  };

  if (!status && !error) {
    return <p className="mcp-note">Reading the export settings...</p>;
  }

  return (
    <div className="mcp-split">
      <section className="mcp-card" aria-label="Exported categories">
        <h3>Exported categories</h3>
        <p className="mcp-note">
          Nothing is exposed until you enable a category. Only read-only showMe functions
          are exported; trade, portfolio, dev and communications categories are never
          exported.
        </p>
        {error ? (
          <p className="mcp-error" role="alert">
            {error}
          </p>
        ) : null}
        {status ? (
          <>
            <ul className="mcp-list" aria-label="Export categories">
              {status.categories.map((category) => {
                const id = `export-${category.id}`;
                return (
                  <li className="mcp-list__item" key={category.id}>
                    <label htmlFor={id} className="mcp-row" style={{ cursor: "pointer" }}>
                      <input
                        id={id}
                        type="checkbox"
                        checked={category.enabled}
                        disabled={savingCategory}
                        onChange={(e) => void toggleCategory(category.id, e.target.checked)}
                      />
                      <span className="mcp-name">{category.label}</span>
                      <span className="mcp-meta">{category.function_count} functions</span>
                    </label>
                  </li>
                );
              })}
            </ul>
            {status.functions.length > 0 ? (
              <>
                <button
                  type="button"
                  className="mcp-note"
                  aria-expanded={showFunctions}
                  onClick={() => setShowFunctions((open) => !open)}
                >
                  {showFunctions ? "Hide functions" : "Choose single functions"}
                </button>
                {showFunctions ? (
                  <ul className="mcp-list" aria-label="Exported functions">
                    {status.functions.map((fn) => {
                      const id = `export-fn-${fn.code}`;
                      return (
                        <li className="mcp-list__item" key={fn.code}>
                          <label htmlFor={id} className="mcp-row" style={{ cursor: "pointer" }}>
                            <input
                              id={id}
                              type="checkbox"
                              checked={!fn.disabled}
                              disabled={savingCategory}
                              onChange={(e) => void toggleFunction(fn.code, e.target.checked)}
                            />
                            <span className="mcp-name">{fn.name}</span>
                            <span className="mcp-meta mcp-mono">{fn.tool}</span>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
              </>
            ) : null}
            <p className="mcp-note">
              {status.tool_count} tools exported as showme_&lt;code&gt;. Never exported:{" "}
              {status.never_exported_categories.join(", ")}.
            </p>
            <p className="mcp-note">
              HTTP endpoint: {status.http_url}. Last read at {clockLabel(status.as_of)}.
            </p>
            {status.tools.length > 0 ? (
              <details>
                <summary className="mcp-note">Show exported tool names</summary>
                <ul
                  className="mcp-mono mcp-scroll"
                  style={{ listStyle: "none", padding: 0 }}
                >
                  {status.tools.map((name) => (
                    <li key={name}>{name}</li>
                  ))}
                </ul>
              </details>
            ) : null}
          </>
        ) : null}
      </section>
      <section className="mcp-card" aria-label="Client configuration">
        <h3>Connect a client</h3>
        <p className="mcp-note">
          Enable a category, copy the snippet, paste it into the file named below and
          restart the client. The stdio snippet starts showMe's MCP server from this source
          checkout. The HTTP snippet needs the showMe sidecar running; it listens on
          loopback only and never contains the real token.
        </p>
        <Tabs
          variant="segmented"
          ariaLabel="Client"
          active={client}
          onChange={(id) => {
            setClient(id as McpExportClient);
            setCopyNote(null);
          }}
          items={[
            { id: "claude_desktop", label: "Claude Desktop" },
            { id: "cursor", label: "Cursor" },
            { id: "http", label: "HTTP" },
          ]}
        />
        {configError ? (
          <p className="mcp-error" role="alert">
            {configError}
          </p>
        ) : null}
        {config ? (
          <>
            <p className="mcp-note">File: {config.file_hint}</p>
            {config.supported && config.text ? (
              <pre
                className="mcp-mono mcp-scroll"
                tabIndex={0}
                aria-label="Client config snippet"
              >
                {config.text}
              </pre>
            ) : (
              <p className="mcp-note">No snippet for this client on this build.</p>
            )}
            {config.notes.map((note) => (
              <p className="mcp-note" key={note}>
                {note}
              </p>
            ))}
            {config.text ? (
              <div className="mcp-actions">
                <button type="button" className="mcp-btn mcp-btn--primary" onClick={copy}>
                  Copy snippet
                </button>
                {copyNote ? (
                  <span className="mcp-note" aria-live="polite">
                    {copyNote}
                  </span>
                ) : null}
              </div>
            ) : null}
          </>
        ) : null}
      </section>
      <AgentActivityPanel visible={visible} />
    </div>
  );
}

/* ---------------------------------------------------------------------- Pane */

export function MCPPane(_props: FunctionPaneProps) {
  const visible = usePaneIsVisible();
  const [section, setSection] = useState<Section>("servers");
  const [servers, setServers] = useState<McpServer[] | null>(null);
  const [serversError, setServersError] = useState<string | null>(null);
  const [readAt, setReadAt] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [pending, setPending] = useState<{ id: string; action: ServerAction } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [logs, setLogs] = useState<{
    id: string;
    lines: McpLogLine[];
    error: string | null;
  }>({
    id: "",
    lines: [],
    error: null,
  });
  const [tools, setTools] = useState<{
    serverId: string | null;
    data: McpToolList | null;
    error: string | null;
  }>({
    serverId: null,
    data: null,
    error: null,
  });
  const [toolQuery, setToolQuery] = useState("");
  const [toolError, setToolError] = useState<string | null>(null);
  const [toolScope, setToolScope] = useState<ToolScope>("server");

  const loadServers = useCallback(async () => {
    try {
      const response = await mcpApi.listServers();
      setServers(response.servers);
      setServersError(null);
      setReadAt(new Date().toISOString());
    } catch (err) {
      setServersError(errorMessage(err));
    }
  }, []);

  useEffect(() => {
    if (!visible) return;
    void loadServers();
    const timer = window.setInterval(() => void loadServers(), STATUS_POLL_MS);
    return () => window.clearInterval(timer);
  }, [visible, loadServers]);

  const active = useMemo(
    () => servers?.find((server) => server.id === selectedId) ?? servers?.[0] ?? null,
    [servers, selectedId],
  );
  const activeId = active?.id ?? null;
  const activeStatus = active?.runtime.status ?? null;

  useEffect(() => {
    if (!visible || section !== "servers" || !activeId) return;
    let cancelled = false;
    const pull = async () => {
      try {
        const response = await mcpApi.logs(activeId, 0);
        if (!cancelled) setLogs({ id: activeId, lines: response.lines, error: null });
      } catch (err) {
        if (!cancelled) setLogs({ id: activeId, lines: [], error: errorMessage(err) });
      }
    };
    void pull();
    const timer = window.setInterval(() => void pull(), LOG_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [visible, section, activeId]);

  const loadTools = useCallback(async (serverId: string) => {
    try {
      const data = await mcpApi.tools(serverId);
      setTools({ serverId, data, error: null });
    } catch (err) {
      setTools({ serverId, data: null, error: errorMessage(err) });
    }
  }, []);

  useEffect(() => {
    if (!visible || !activeId || activeStatus !== "running") return;
    if (section !== "tools" && section !== "call") return;
    void loadTools(activeId);
  }, [visible, section, activeId, activeStatus, loadTools]);

  const runAction = async (action: ServerAction) => {
    if (!active || pending) return;
    setPending({ id: active.id, action });
    setActionError(null);
    try {
      await ACTIONS[action](active.id);
      await loadServers();
    } catch (err) {
      setActionError(`${active.name}: ${errorMessage(err)}`);
    } finally {
      setPending(null);
    }
  };

  const removeActive = async () => {
    if (!active) return;
    setRemoveBusy(true);
    try {
      await mcpApi.deleteServer(active.id);
      setConfirmRemove(false);
      setSelectedId(null);
      await loadServers();
    } catch (err) {
      setActionError(`${active.name}: ${errorMessage(err)}`);
      setConfirmRemove(false);
    } finally {
      setRemoveBusy(false);
    }
  };

  const setToolEnabledLocal = (names: Set<string>, enabled: boolean) =>
    setTools((prev) => {
      if (!prev.data) return prev;
      const rows = prev.data.tools.map((row) =>
        names.has(row.name) ? { ...row, enabled } : row,
      );
      return {
        ...prev,
        data: {
          ...prev.data,
          tools: rows,
          enabled_count: rows.filter((row) => row.enabled).length,
        },
      };
    });

  const toggleTool = async (tool: McpToolRow, enabled: boolean) => {
    if (!activeId) return;
    setToolError(null);
    setToolEnabledLocal(new Set([tool.name]), enabled);
    try {
      await mcpApi.setToolEnabled(activeId, tool.name, enabled);
    } catch (err) {
      setToolError(errorMessage(err));
      void loadTools(activeId);
    }
  };

  const bulkTools = async (enabled: boolean, rows: McpToolRow[]) => {
    if (!activeId || rows.length === 0) return;
    const names = rows.map((row) => row.name);
    setToolError(null);
    setToolEnabledLocal(new Set(names), enabled);
    try {
      await mcpApi.bulkTools(activeId, enabled, names);
    } catch (err) {
      setToolError(errorMessage(err));
      void loadTools(activeId);
    }
  };

  const sameServerTools =
    tools.serverId === activeId ? tools : { serverId: activeId, data: null, error: null };
  const logsForActive =
    logs.id === activeId ? logs : { id: activeId ?? "", lines: [], error: null };
  const pendingAction = pending && pending.id === activeId ? pending.action : null;

  const toolsNotice =
    activeStatus !== "running"
      ? "Start the server to list its tools."
      : sameServerTools.error
        ? null
        : sameServerTools.data == null
          ? "Loading tools..."
          : null;

  const headerTrailing = (
    <span className="mcp-meta" aria-live="polite">
      {servers ? `${servers.length} server${servers.length === 1 ? "" : "s"}` : "Loading"}
    </span>
  );

  return (
    <Pane>
      <PaneHeader
        code="MCP"
        title="MCP Servers"
        subtitle="External tool servers and showMe's own MCP export. Status updates automatically."
        trailing={headerTrailing}
      />
      <PaneBody>
        <div className="mcp-pane">
          <div className="mcp-tab-host">
            <Tabs
              variant="segmented"
              ariaLabel="MCP sections"
              active={section}
              onChange={(id) => setSection(id as Section)}
              items={SECTION_ITEMS}
            />
          </div>

          {section === "servers" ? (
            <>
              {serversError ? (
                <p className="mcp-error" role="alert">
                  Could not read the server registry: {serversError}
                </p>
              ) : null}
              {actionError ? (
                <p className="mcp-error" role="alert">
                  {actionError}
                </p>
              ) : null}
              {servers && servers.length === 0 && !showAdd ? (
                <Empty
                  title="No MCP servers yet"
                  body="Add a local program or a remote MCP endpoint. Nothing starts until you press Start."
                  action={
                    <button
                      type="button"
                      className="mcp-btn mcp-btn--primary"
                      onClick={() => setShowAdd(true)}
                    >
                      Add server
                    </button>
                  }
                />
              ) : null}
              {servers && servers.length > 0 ? (
                <div className="mcp-split">
                  <div className="mcp-pane">
                    <ServerList
                      servers={servers}
                      activeId={activeId}
                      onSelect={setSelectedId}
                    />
                    {showAdd ? null : (
                      <div className="mcp-actions">
                        <button
                          type="button"
                          className="mcp-btn"
                          onClick={() => setShowAdd(true)}
                        >
                          Add server
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="mcp-pane">
                    {showAdd ? (
                      <AddServerForm
                        onCreated={(created) => {
                          setShowAdd(false);
                          setSelectedId(created.id);
                          void loadServers();
                        }}
                        onCancel={() => setShowAdd(false)}
                      />
                    ) : active ? (
                      <ServerDetail
                        server={active}
                        pending={pendingAction}
                        onAction={(action) => void runAction(action)}
                        onRemove={() => setConfirmRemove(true)}
                        logs={logsForActive.lines}
                        logsError={logsForActive.error}
                      />
                    ) : null}
                  </div>
                </div>
              ) : null}
              {showAdd && servers && servers.length === 0 ? (
                <AddServerForm
                  onCreated={(created) => {
                    setShowAdd(false);
                    setSelectedId(created.id);
                    void loadServers();
                  }}
                  onCancel={() => setShowAdd(false)}
                />
              ) : null}
              {servers === null && !serversError ? (
                <p className="mcp-note">Reading the server registry...</p>
              ) : null}
            </>
          ) : null}

          {section === "tools" ? (
            <div className="mcp-tab-host">
              <Tabs
                variant="segmented"
                ariaLabel="Tool scope"
                active={toolScope}
                onChange={(id) => setToolScope(id as ToolScope)}
                items={[
                  { id: "server", label: "This server" },
                  { id: "all", label: "All running servers" },
                ]}
              />
            </div>
          ) : null}

          {section === "tools" && toolScope === "all" ? (
            <AllServersTools servers={(servers ?? []).filter((s) => s.runtime.status === "running")} />
          ) : section === "tools" ? (
            active && sameServerTools.data ? (
              <>
                {toolsNotice ? <p className="mcp-note">{toolsNotice}</p> : null}
                <ToolsMatrix
                  serverName={active.name}
                  data={sameServerTools.data}
                  query={toolQuery}
                  onQuery={setToolQuery}
                  onToggle={(tool, enabled) => void toggleTool(tool, enabled)}
                  onBulk={(enabled, rows) => void bulkTools(enabled, rows)}
                  error={toolError ?? sameServerTools.error}
                />
              </>
            ) : (
              <Empty
                title={active ? "No tool list yet" : "No server selected"}
                body={
                  active
                    ? (toolsNotice ??
                      sameServerTools.error ??
                      "Tools appear here once the server answers.")
                    : "Add a server in the Servers tab first."
                }
              />
            )
          ) : null}

          {section === "call" ? (
            active && activeStatus === "running" && sameServerTools.data ? (
              <CallPanel
                key={activeId ?? ""}
                serverId={active.id}
                tools={sameServerTools.data.tools}
              />
            ) : (
              <Empty
                title="Server not running"
                body={
                  active
                    ? "Start the server, then choose a tool to call."
                    : "Add a server in the Servers tab first."
                }
              />
            )
          ) : null}

          {section === "export" ? (
            <ExportPanel visible={visible && section === "export"} />
          ) : null}
        </div>
      </PaneBody>
      <PaneFooter>
        <span className="mcp-note">
          Source: local MCP registry in the showMe data folder. Status read at{" "}
          {clockLabel(readAt)}. Status refreshes every {STATUS_POLL_MS / 1000} s and logs
          every {LOG_POLL_MS / 1000} s while this pane is visible.
        </span>
      </PaneFooter>
      <ConfirmDialog
        open={confirmRemove}
        title={active ? `Remove ${active.name}?` : "Remove server?"}
        body="The server is stopped first. Its saved command, arguments and environment are deleted from the registry. This cannot be undone."
        confirmLabel="Remove"
        destructive
        busy={removeBusy}
        onConfirm={() => void removeActive()}
        onCancel={() => setConfirmRemove(false)}
      />
    </Pane>
  );
}
