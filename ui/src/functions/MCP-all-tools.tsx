/**
 * MCP tools across every running server: one combined table with a Server
 * column, search over server and tool names, per-row and bulk enable/disable,
 * and honest counts. A server whose tool list failed is named, never counted
 * as zero tools. showMe's own exported functions are counted separately.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  errorMessage,
  mcpApi,
  type McpExportStatus,
  type McpServer,
  type McpToolRow,
} from "@/lib/mcp";
import { Pill } from "@/design-system";
// NOTE: the pane's own tool matrix lives in MCP.tsx; this file only adds the all-servers view.

export interface ServerToolGroup {
  serverId: string;
  serverName: string;
  tools: McpToolRow[];
  /** Set when the server's tool list could not be read; its tools are then unknown. */
  error: string | null;
}

export interface CombinedToolRow extends McpToolRow {
  serverId: string;
  serverName: string;
}

export interface CombinedToolSummary {
  /** Rows after the search filter, in server order. */
  rows: CombinedToolRow[];
  /** External tools across servers whose list loaded (before the search filter). */
  total: number;
  enabled: number;
  /** Servers whose tool list loaded. */
  listedServers: number;
  /** Names of servers whose tool list failed to load. */
  failedServers: string[];
}

/** Pure: combine per-server tool lists, applying a case-insensitive search. */
export function combineToolGroups(
  groups: ServerToolGroup[],
  query: string,
): CombinedToolSummary {
  const listed = groups.filter((g) => g.error == null);
  const all: CombinedToolRow[] = listed.flatMap((g) =>
    g.tools.map((tool) => ({ ...tool, serverId: g.serverId, serverName: g.serverName })),
  );
  const q = query.trim().toLowerCase();
  const rows = q
    ? all.filter(
        (row) =>
          row.name.toLowerCase().includes(q) ||
          row.description.toLowerCase().includes(q) ||
          row.serverName.toLowerCase().includes(q),
      )
    : all;
  return {
    rows,
    total: all.length,
    enabled: all.filter((row) => row.enabled).length,
    listedServers: listed.length,
    failedServers: groups.filter((g) => g.error != null).map((g) => g.serverName),
  };
}

/** Pure: the showMe-side count line. Null means the export status is unknown. */
export function internalToolsLabel(status: McpExportStatus | null): string | null {
  if (!status) return null;
  const enabled = status.enabled_categories.length;
  return `${status.tool_count} showMe function${status.tool_count === 1 ? "" : "s"} exported to MCP clients from ${enabled} enabled categor${enabled === 1 ? "y" : "ies"} (managed in the Export tab)`;
}

export function AllServersTools({ servers }: { servers: McpServer[] }) {
  const [groups, setGroups] = useState<ServerToolGroup[]>([]);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [internal, setInternal] = useState<McpExportStatus | null>(null);
  const [internalError, setInternalError] = useState<string | null>(null);
  const baseId = useId();

  // Re-read the server list through a ref so the effect depends only on which servers exist.
  const serversRef = useRef(servers);
  serversRef.current = servers;
  const serverKey = servers.map((s) => s.id).join("|");

  const loadAll = useCallback(async () => {
    const current = serversRef.current;
    setLoading(true);
    const results = await Promise.allSettled(current.map((s) => mcpApi.tools(s.id)));
    setGroups(
      results.map((result, i) => {
        const server = current[i];
        if (result.status === "fulfilled") {
          return {
            serverId: server.id,
            serverName: server.name,
            tools: result.value.tools,
            error: null,
          };
        }
        return {
          serverId: server.id,
          serverName: server.name,
          tools: [],
          error: errorMessage(result.reason),
        };
      }),
    );
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadAll();
  }, [serverKey, loadAll]);

  useEffect(() => {
    let cancelled = false;
    mcpApi
      .exportStatus()
      .then((status) => {
        if (!cancelled) setInternal(status);
      })
      .catch((err: unknown) => {
        if (!cancelled) setInternalError(errorMessage(err));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const summary = useMemo(() => combineToolGroups(groups, query), [groups, query]);
  const internalLabel = internalToolsLabel(internal);

  const setLocal = (serverId: string, names: Set<string>, enabled: boolean) =>
    setGroups((prev) =>
      prev.map((g) =>
        g.serverId !== serverId
          ? g
          : {
              ...g,
              tools: g.tools.map((t) => (names.has(t.name) ? { ...t, enabled } : t)),
            },
      ),
    );

  const toggle = async (row: CombinedToolRow, enabled: boolean) => {
    setError(null);
    setLocal(row.serverId, new Set([row.name]), enabled);
    try {
      await mcpApi.setToolEnabled(row.serverId, row.name, enabled);
    } catch (err) {
      setError(`${row.serverName}: ${errorMessage(err)}`);
      void loadAll();
    }
  };

  const bulk = async (enabled: boolean, rows: CombinedToolRow[]) => {
    if (rows.length === 0) return;
    setError(null);
    const byServer = new Map<string, { name: string; names: string[] }>();
    for (const row of rows) {
      const entry = byServer.get(row.serverId) ?? { name: row.serverName, names: [] };
      entry.names.push(row.name);
      byServer.set(row.serverId, entry);
    }
    for (const [serverId, entry] of byServer) {
      setLocal(serverId, new Set(entry.names), enabled);
    }
    const outcomes = await Promise.allSettled(
      [...byServer].map(([serverId, entry]) =>
        mcpApi.bulkTools(serverId, enabled, entry.names),
      ),
    );
    const failed = outcomes
      .map((o, i) => (o.status === "rejected" ? [...byServer.values()][i].name : null))
      .filter((n): n is string => n !== null);
    if (failed.length > 0) {
      setError(`Could not change tools on: ${failed.join(", ")}`);
      void loadAll();
    }
  };

  if (servers.length === 0) {
    return (
      <p className="mcp-note">
        Start a server to see its tools here. Stopped servers are not listed.
      </p>
    );
  }

  return (
    <div className="mcp-card">
      <div className="mcp-actions">
        <label htmlFor={`${baseId}-search`} className="mcp-field__label">
          Search all tools
        </label>
        <input
          id={`${baseId}-search`}
          className="mcp-input"
          type="search"
          placeholder="Tool, description or server"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <button
          type="button"
          className="mcp-btn"
          disabled={summary.rows.length === 0}
          onClick={() => void bulk(true, summary.rows)}
        >
          Enable shown
        </button>
        <button
          type="button"
          className="mcp-btn"
          disabled={summary.rows.length === 0}
          onClick={() => void bulk(false, summary.rows)}
        >
          Disable shown
        </button>
      </div>
      <p className="mcp-note" aria-live="polite">
        {loading && groups.length === 0
          ? "Loading tools from running servers..."
          : `${summary.enabled} of ${summary.total} external tools enabled across ${summary.listedServers} running server${summary.listedServers === 1 ? "" : "s"}.`}
        {summary.failedServers.length > 0
          ? ` Could not list tools for: ${summary.failedServers.join(", ")}. Their tools are not counted.`
          : ""}
      </p>
      <p className="mcp-note">
        {internalLabel ??
          (internalError
            ? `showMe's own function count is unavailable: ${internalError}`
            : "Loading showMe's own function count...")}
      </p>
      {error ? (
        <p className="mcp-error" role="alert">
          {error}
        </p>
      ) : null}
      {summary.rows.length === 0 ? (
        <p className="mcp-empty">
          {summary.total === 0
            ? "No external tools were listed."
            : "No tool matches this search."}
        </p>
      ) : (
        <div className="mcp-scroll">
          <table
            aria-label="Tools of all running servers"
            style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}
          >
            <thead>
              <tr>
                <th scope="col" style={{ textAlign: "left", width: 56 }}>
                  On
                </th>
                <th scope="col" style={{ textAlign: "left" }}>
                  Server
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
              {summary.rows.map((row) => (
                <tr
                  key={`${row.serverId}:${row.name}`}
                  style={{ borderTop: "1px solid var(--border-subtle)" }}
                >
                  <td style={{ padding: "6px 4px" }}>
                    <input
                      type="checkbox"
                      checked={row.enabled}
                      aria-label={`Enable ${row.name} on ${row.serverName}`}
                      onChange={(e) => void toggle(row, e.target.checked)}
                    />
                  </td>
                  <td style={{ padding: "6px 4px", color: "var(--text-mute)" }}>
                    {row.serverName}
                  </td>
                  <td style={{ padding: "6px 4px", verticalAlign: "top" }}>
                    <span className="mcp-tool-name">{row.name}</span>{" "}
                    {row.write_like ? (
                      <Pill tone="warn" variant="soft" withDot={false}>
                        write-like
                      </Pill>
                    ) : null}
                  </td>
                  <td style={{ padding: "6px 4px", color: "var(--text-mute)" }}>
                    {row.description || "No description."}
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
