/**
 * All-servers MCP tool view: combined counts, failed servers named (never counted
 * as zero), search across server names, and per-row enable through the API.
 * The sidecar is mocked; the suite never touches the network.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AllServersTools,
  combineToolGroups,
  internalToolsLabel,
  type ServerToolGroup,
} from "./MCP-all-tools";
import type { McpExportStatus, McpServer } from "@/lib/mcp";

vi.mock("@/lib/sidecar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sidecar")>();
  return {
    ...actual,
    sidecarFetch: vi.fn(),
  };
});

import { sidecarFetch } from "@/lib/sidecar";
const sidecarMock = sidecarFetch as unknown as ReturnType<typeof vi.fn>;

function server(id: string, name: string): McpServer {
  return { id, name, runtime: { status: "running" } } as unknown as McpServer;
}

const TOOL_READ = {
  name: "read_quote",
  description: "Latest quote",
  input_schema: {},
  write_like: false,
  enabled: true,
};
const TOOL_WRITE = {
  name: "write_order",
  description: "Place an order",
  input_schema: {},
  write_like: true,
  enabled: false,
};

const EXPORT: McpExportStatus = {
  enabled_categories: ["market", "news"],
  categories: [],
  tool_count: 12,
  tools: [],
  excluded_codes: [],
  never_exported_categories: [],
  state_path: "",
  stdio_supported: true,
  http_url: "",
  as_of: "2026-11-29T10:00:00Z",
  functions: [],
  disabled_functions: [],
};

describe("combineToolGroups", () => {
  const groups: ServerToolGroup[] = [
    { serverId: "A", serverName: "Alpha", tools: [TOOL_READ, TOOL_WRITE], error: null },
    { serverId: "B", serverName: "Beta", tools: [], error: "connection refused" },
  ];

  it("counts only servers whose list loaded and names the failed ones", () => {
    const s = combineToolGroups(groups, "");
    expect(s.total).toBe(2);
    expect(s.enabled).toBe(1);
    expect(s.listedServers).toBe(1);
    expect(s.failedServers).toEqual(["Beta"]);
  });

  it("searches tool names, descriptions and server names", () => {
    expect(combineToolGroups(groups, "order").rows.map((r) => r.name)).toEqual([
      "write_order",
    ]);
    expect(combineToolGroups(groups, "alpha").rows).toHaveLength(2);
    expect(combineToolGroups(groups, "beta").rows).toHaveLength(0);
    expect(combineToolGroups(groups, "beta").total).toBe(2);
  });

  it("attaches the owning server to every row", () => {
    const rows = combineToolGroups(groups, "").rows;
    expect(rows[0]).toMatchObject({ serverId: "A", serverName: "Alpha" });
  });
});

describe("internalToolsLabel", () => {
  it("is null while the export status is unknown, never a zero", () => {
    expect(internalToolsLabel(null)).toBeNull();
  });

  it("reports the exported function count and enabled categories", () => {
    expect(internalToolsLabel(EXPORT)).toContain("12 showMe functions exported");
    expect(internalToolsLabel(EXPORT)).toContain("2 enabled categories");
  });
});

describe("AllServersTools", () => {
  beforeEach(() => {
    sidecarMock.mockImplementation(async (path: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      if (path === "/api/mcp/export") return EXPORT;
      if (path === "/api/mcp/tools?server_id=A") {
        return {
          server_id: "A",
          server_name: "Alpha",
          tools: [TOOL_READ, TOOL_WRITE],
          count: 2,
          enabled_count: 1,
          as_of: "",
        };
      }
      if (path === "/api/mcp/tools?server_id=B") throw new Error("connection refused");
      if (path === "/api/mcp/tools/A/read_quote" && method === "PUT")
        return { updated: 1, enabled: false };
      throw new Error(`unexpected sidecar call: ${method} ${path}`);
    });
  });

  afterEach(() => {
    cleanup();
    sidecarMock.mockReset();
  });

  it("shows one combined table, the honest counts and the failed server by name", async () => {
    render(<AllServersTools servers={[server("A", "Alpha"), server("B", "Beta")]} />);
    expect(
      await screen.findByRole("table", { name: /tools of all running servers/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/1 of 2 external tools enabled across 1 running server\./),
    ).toBeInTheDocument();
    expect(screen.getByText(/could not list tools for: beta/i)).toBeInTheDocument();
    expect(screen.getByText(/12 showMe functions exported/)).toBeInTheDocument();
  });

  it("disables a row through the per-server API and names the server in the control", async () => {
    render(<AllServersTools servers={[server("A", "Alpha"), server("B", "Beta")]} />);
    const box = await screen.findByRole("checkbox", { name: "Enable read_quote on Alpha" });
    fireEvent.click(box);
    await waitFor(() =>
      expect(sidecarMock).toHaveBeenCalledWith(
        "/api/mcp/tools/A/read_quote",
        expect.objectContaining({ method: "PUT" }),
      ),
    );
  });

  it("says so when no server is running instead of showing an empty table", () => {
    render(<AllServersTools servers={[]} />);
    expect(screen.getByText(/start a server to see its tools here/i)).toBeInTheDocument();
  });
});
