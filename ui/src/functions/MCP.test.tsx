/**
 * MCP Servers pane. The sidecar is mocked; no process starts and no socket opens.
 *
 * Covers: status lamps and honest null tool counts, start, add-server
 * validation before any POST, tool matrix toggles and search, the generated
 * test-call form, the export category toggle, and secret masking in the view.
 */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MCPPane } from "./MCP";
import type {
  McpActivityPayload,
  McpExportStatus,
  McpServer,
  McpToolList,
} from "@/lib/mcp";

vi.mock("@/lib/sidecar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sidecar")>();
  return {
    ...actual,
    sidecarFetch: vi.fn(() => Promise.reject(new Error("no sidecar in tests"))),
  };
});

import { sidecarFetch } from "@/lib/sidecar";

const sidecarMock = sidecarFetch as unknown as ReturnType<typeof vi.fn>;
const AS_OF = "2026-11-29T10:00:00+00:00";

function makeServer(
  overrides: Partial<McpServer> & { status?: McpServer["runtime"]["status"] } = {},
): McpServer {
  const { status = "stopped", ...rest } = overrides;
  return {
    id: "aaa111",
    name: "files",
    transport: "stdio",
    command: "npx",
    args: ["-y", "@x/files"],
    env: { API_TOKEN: "********" },
    env_keys: ["API_TOKEN"],
    url: "",
    headers: {},
    auto_start: false,
    enabled: true,
    created_at: "2026-11-01T00:00:00+00:00",
    updated_at: "2026-11-01T00:00:00+00:00",
    runtime: {
      status,
      started_at: null,
      last_error: null,
      server_info: null,
      tool_count: null,
      log_lines: 0,
      as_of: AS_OF,
    },
    ...rest,
  };
}

const TOOLS: McpToolList = {
  server_id: "aaa111",
  server_name: "files",
  tools: [
    {
      name: "read_file",
      description: "Read a file from disk",
      input_schema: {
        type: "object",
        required: ["path"],
        properties: {
          path: { type: "string", description: "Absolute path" },
          max_bytes: { type: "integer" },
        },
      },
      write_like: false,
      enabled: true,
    },
    {
      name: "delete_file",
      description: "Delete a file",
      input_schema: { type: "object", properties: {} },
      write_like: true,
      enabled: false,
    },
  ],
  count: 2,
  enabled_count: 1,
  as_of: AS_OF,
};

const EXPORT: McpExportStatus = {
  enabled_categories: [],
  categories: [
    { id: "equities", label: "Equities", function_count: 12, enabled: false },
    { id: "macro", label: "Macro", function_count: 7, enabled: false },
  ],
  tool_count: 0,
  tools: [],
  functions: [],
  disabled_functions: [],
  excluded_codes: [],
  never_exported_categories: ["trade_execution", "portfolio"],
  state_path: "C:/data/mcp_export.json",
  stdio_supported: true,
  http_url: "http://127.0.0.1:8765/api/mcp/export/http",
  as_of: AS_OF,
};

interface Backend {
  servers: McpServer[];
  tools: McpToolList;
  export: McpExportStatus;
  activity?: McpActivityPayload;
}

const NO_ACTIVITY: McpActivityPayload = {
  rows: [],
  count: 0,
  cap: 200,
  as_of: AS_OF,
  scope: "Requests to this sidecar since it started.",
};

function installBackend(backend: Backend): void {
  sidecarMock.mockImplementation(async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (path === "/api/mcp/servers" && method === "GET") {
      return { servers: backend.servers, count: backend.servers.length };
    }
    if (path === "/api/mcp/servers" && method === "POST") {
      return makeServer({ id: "new111", name: "created", status: "stopped" });
    }
    if (/^\/api\/mcp\/servers\/[^/]+\/logs/.test(path)) {
      return { server_id: "aaa111", lines: [], last_seq: 0, as_of: AS_OF };
    }
    if (/^\/api\/mcp\/servers\/[^/]+\/(start|stop|restart)$/.test(path)) {
      return makeServer({ status: "running" });
    }
    if (path.startsWith("/api/mcp/tools?server_id=")) return backend.tools;
    if (path.startsWith("/api/mcp/tools/") && method === "PUT") {
      return { updated: 1, enabled: JSON.parse(String(init?.body)).enabled };
    }
    if (path.startsWith("/api/mcp/tools/") && method === "POST") {
      return { updated: 2, enabled: true };
    }
    if (path === "/api/mcp/call" && method === "POST") {
      return {
        server_id: "aaa111",
        tool: "read_file",
        ok: true,
        is_error: false,
        data_mode: "external",
        source: "mcp:files",
        as_of: AS_OF,
        truncated: false,
        bytes: 20,
        result_id: null,
        result: { content: "hello" },
      };
    }
    if (path === "/api/mcp/export" && method === "GET") return backend.export;
    if (path === "/api/mcp/export/activity") return backend.activity ?? NO_ACTIVITY;
    if (path === "/api/mcp/export" && method === "PUT") {
      const body = JSON.parse(String(init?.body)) as {
        enabled_categories?: string[];
        disabled_functions?: string[];
      };
      if (body.disabled_functions) {
        return { ...backend.export, disabled_functions: body.disabled_functions };
      }
      return { ...backend.export, enabled_categories: body.enabled_categories ?? [] };
    }
    if (path.startsWith("/api/mcp/export/config")) {
      return {
        client: "claude_desktop",
        file_hint: "claude_desktop_config.json",
        supported: true,
        config: { mcpServers: {} },
        text: '{\n  "mcpServers": {}\n}',
        notes: [],
        as_of: AS_OF,
      };
    }
    throw new Error(`unexpected request ${method} ${path}`);
  });
}

function callsTo(method: string, pathPart: string): unknown[][] {
  return sidecarMock.mock.calls.filter(
    ([path, init]) =>
      String(path).includes(pathPart) &&
      ((init as RequestInit | undefined)?.method ?? "GET") === method,
  );
}

beforeEach(() => {
  sidecarMock.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("MCPPane servers", () => {
  it("lists servers with status labels and selects the first one", async () => {
    installBackend({
      servers: [
        makeServer({ id: "aaa111", name: "files", status: "stopped" }),
        makeServer({ id: "bbb222", name: "broken", status: "error" }),
      ],
      tools: TOOLS,
      export: EXPORT,
    });
    render(<MCPPane code="MCP" />);

    const list = await screen.findByRole("list", { name: "MCP servers" });
    expect(within(list).getByText("files")).toBeTruthy();
    expect(within(list).getByText("Error")).toBeTruthy();
    const detail = screen.getByRole("region", { name: "Server files" });
    expect(within(detail).getByText("Stopped")).toBeTruthy();
    expect(within(detail).getByText(/not loaded/)).toBeTruthy();
  });

  it("shows only the names of environment values and never the values", async () => {
    installBackend({
      servers: [makeServer({ env: { API_TOKEN: "********" }, env_keys: ["API_TOKEN"] })],
      tools: TOOLS,
      export: EXPORT,
    });
    render(<MCPPane code="MCP" />);
    expect(await screen.findByText(/Environment names: API_TOKEN/)).toBeTruthy();
    expect(screen.queryByText(/sk-live/)).toBeNull();
  });

  it("says the values are stored in the OS keychain", async () => {
    installBackend({
      servers: [makeServer({ env: { API_TOKEN: "********" }, env_keys: ["API_TOKEN"] })],
      tools: TOOLS,
      export: EXPORT,
    });
    render(<MCPPane code="MCP" />);
    expect(await screen.findByText(/stored in the OS keychain/)).toBeTruthy();
    expect(screen.queryByText(/still in the registry file/)).toBeNull();
  });

  it("warns when an older registry still holds the values in the file", async () => {
    installBackend({
      servers: [
        makeServer({
          env: { API_TOKEN: "********" },
          env_keys: ["API_TOKEN"],
          secret_storage: "file_pending_keychain",
        }),
      ],
      tools: TOOLS,
      export: EXPORT,
    });
    render(<MCPPane code="MCP" />);
    expect(await screen.findByText(/still in\s+the registry file/)).toBeTruthy();
  });

  it("starts the selected server with a POST to its start route", async () => {
    installBackend({
      servers: [makeServer({ status: "stopped" })],
      tools: TOOLS,
      export: EXPORT,
    });
    render(<MCPPane code="MCP" />);

    const start = await screen.findByRole("button", { name: "Start" });
    fireEvent.click(start);
    await waitFor(() =>
      expect(callsTo("POST", "/api/mcp/servers/aaa111/start")).toHaveLength(1),
    );
  });

  it("blocks an invalid add-server form before any POST is sent", async () => {
    installBackend({ servers: [makeServer()], tools: TOOLS, export: EXPORT });
    render(<MCPPane code="MCP" />);

    fireEvent.click(await screen.findByRole("button", { name: "Add server" }));
    const form = screen.getByRole("form", { name: "Add MCP server" });
    fireEvent.click(within(form).getByRole("button", { name: "Add server" }));

    const alert = await within(form).findByRole("alert");
    expect(alert.textContent).toContain("Name is required.");
    expect(alert.textContent).toContain(
      "A command is required for a local (stdio) server.",
    );
    expect(callsTo("POST", "/api/mcp/servers")).toHaveLength(0);
  });
});

describe("MCPPane catalog install confirm", () => {
  it("refuses to save a catalog entry whose <placeholder> argument was left unreplaced", async () => {
    installBackend({ servers: [makeServer()], tools: TOOLS, export: EXPORT });
    render(<MCPPane code="MCP" />);

    fireEvent.click(await screen.findByRole("button", { name: "Add server" }));
    const form = screen.getByRole("form", { name: "Add MCP server" });
    fireEvent.change(within(form).getByLabelText(/start from a known server/i), {
      target: { value: "git" },
    });
    fireEvent.click(within(form).getByLabelText(/i have read this command/i));
    fireEvent.click(within(form).getByRole("button", { name: "Add server" }));
    expect(await within(form).findByText(/replace each <\.\.\.> placeholder/i)).toBeTruthy();
    expect(callsTo("POST", "/api/mcp/servers")).toHaveLength(0);
  });

  it("pre-fills from a catalog entry but saves nothing until the command is confirmed", async () => {
    installBackend({ servers: [makeServer()], tools: TOOLS, export: EXPORT });
    render(<MCPPane code="MCP" />);

    fireEvent.click(await screen.findByRole("button", { name: "Add server" }));
    const form = screen.getByRole("form", { name: "Add MCP server" });
    fireEvent.change(within(form).getByLabelText(/start from a known server/i), {
      target: { value: "fetch" },
    });
    expect((within(form).getByLabelText("Name") as HTMLInputElement).value).toBe("Fetch");
    expect(within(form).getByTestId("mcp-catalog-review").textContent).toContain("uvx mcp-server-fetch");

    fireEvent.click(within(form).getByRole("button", { name: "Add server" }));
    expect(await within(form).findByText(/confirm that you have read the command/i)).toBeTruthy();
    expect(callsTo("POST", "/api/mcp/servers")).toHaveLength(0);

    fireEvent.click(within(form).getByLabelText(/i have read this command/i));
    fireEvent.click(within(form).getByRole("button", { name: "Add server" }));
    await waitFor(() => expect(callsTo("POST", "/api/mcp/servers")).toHaveLength(1));
    const [, init] = callsTo("POST", "/api/mcp/servers")[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toMatchObject({ command: "uvx", args: ["mcp-server-fetch"] });
  });

  it("a blank form needs no confirm and shows no catalog review", async () => {
    installBackend({ servers: [makeServer()], tools: TOOLS, export: EXPORT });
    render(<MCPPane code="MCP" />);
    fireEvent.click(await screen.findByRole("button", { name: "Add server" }));
    const form = screen.getByRole("form", { name: "Add MCP server" });
    expect(within(form).queryByTestId("mcp-catalog-review")).toBeNull();
  });
});

describe("MCPPane tools", () => {
  it("toggles one tool with a PUT to its route", async () => {
    installBackend({
      servers: [
        makeServer({
          status: "running",
          runtime: { ...makeServer().runtime, status: "running", tool_count: 2 },
        }),
      ],
      tools: TOOLS,
      export: EXPORT,
    });
    render(<MCPPane code="MCP" />);

    fireEvent.click(await screen.findByRole("tab", { name: "Tools" }));
    const checkbox = await screen.findByRole("checkbox", { name: "Enable delete_file" });
    expect((checkbox as HTMLInputElement).checked).toBe(false);
    fireEvent.click(checkbox);
    await waitFor(() =>
      expect(callsTo("PUT", "/api/mcp/tools/aaa111/delete_file")).toHaveLength(1),
    );
  });

  it("filters the matrix by name and shows an empty state when nothing matches", async () => {
    installBackend({
      servers: [
        makeServer({
          status: "running",
          runtime: { ...makeServer().runtime, status: "running", tool_count: 2 },
        }),
      ],
      tools: TOOLS,
      export: EXPORT,
    });
    render(<MCPPane code="MCP" />);
    fireEvent.click(await screen.findByRole("tab", { name: "Tools" }));
    await screen.findByRole("checkbox", { name: "Enable read_file" });

    const search = screen.getByRole("searchbox");
    fireEvent.change(search, { target: { value: "zzz" } });
    expect(screen.getByText("No tool matches this search.")).toBeTruthy();

    fireEvent.change(search, { target: { value: "disk" } });
    expect(screen.queryByRole("checkbox", { name: "Enable delete_file" })).toBeNull();
    expect(screen.getByRole("checkbox", { name: "Enable read_file" })).toBeTruthy();
  });

  it("asks the user to start the server before listing tools", async () => {
    installBackend({
      servers: [makeServer({ status: "stopped" })],
      tools: TOOLS,
      export: EXPORT,
    });
    render(<MCPPane code="MCP" />);
    fireEvent.click(await screen.findByRole("tab", { name: "Tools" }));
    expect(await screen.findByText("Start the server to list its tools.")).toBeTruthy();
    expect(callsTo("GET", "/api/mcp/tools")).toHaveLength(0);
  });
});

describe("MCPPane test call", () => {
  it("generates a form from the schema and posts the built arguments", async () => {
    installBackend({
      servers: [
        makeServer({
          status: "running",
          runtime: { ...makeServer().runtime, status: "running", tool_count: 2 },
        }),
      ],
      tools: TOOLS,
      export: EXPORT,
    });
    render(<MCPPane code="MCP" />);
    fireEvent.click(await screen.findByRole("tab", { name: "Test call" }));

    const form = await screen.findByRole("form", { name: "Test call" });
    const pathInput = within(form).getByLabelText(/path \(required\)/);
    fireEvent.change(pathInput, { target: { value: "/tmp/a.txt" } });
    fireEvent.click(within(form).getByRole("button", { name: "Call tool" }));

    await waitFor(() => expect(callsTo("POST", "/api/mcp/call")).toHaveLength(1));
    const [, init] = callsTo("POST", "/api/mcp/call")[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({
      server_id: "aaa111",
      tool: "read_file",
      arguments: { path: "/tmp/a.txt" },
    });
    expect(await screen.findByText(/"content": "hello"/)).toBeTruthy();
  });

  it("names the missing required field and does not post", async () => {
    installBackend({
      servers: [
        makeServer({
          status: "running",
          runtime: { ...makeServer().runtime, status: "running", tool_count: 2 },
        }),
      ],
      tools: TOOLS,
      export: EXPORT,
    });
    render(<MCPPane code="MCP" />);
    fireEvent.click(await screen.findByRole("tab", { name: "Test call" }));
    const form = await screen.findByRole("form", { name: "Test call" });
    fireEvent.click(within(form).getByRole("button", { name: "Call tool" }));

    expect(
      await within(form.parentElement as HTMLElement).findByText("path is required."),
    ).toBeTruthy();
    expect(callsTo("POST", "/api/mcp/call")).toHaveLength(0);
  });
});

describe("MCPPane export", () => {
  it("toggles an export category with a PUT that carries the new list", async () => {
    installBackend({ servers: [makeServer()], tools: TOOLS, export: EXPORT });
    render(<MCPPane code="MCP" />);
    fireEvent.click(await screen.findByRole("tab", { name: "Export" }));

    const equities = await screen.findByRole("checkbox", { name: /Equities/ });
    fireEvent.click(equities);
    await waitFor(() => expect(callsTo("PUT", "/api/mcp/export")).toHaveLength(1));
    const [, init] = callsTo("PUT", "/api/mcp/export")[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ enabled_categories: ["equities"] });
    expect(screen.getByText(/Never exported: trade_execution, portfolio/)).toBeTruthy();
  });

  it("loads the client snippet for the chosen client", async () => {
    installBackend({ servers: [makeServer()], tools: TOOLS, export: EXPORT });
    render(<MCPPane code="MCP" />);
    fireEvent.click(await screen.findByRole("tab", { name: "Export" }));
    expect(await screen.findByLabelText("Client config snippet")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Cursor" }));
    await waitFor(() => expect(callsTo("GET", "/api/mcp/export/config")).toHaveLength(2));
    expect(
      sidecarMock.mock.calls.some(([path]) => String(path).includes("client=cursor")),
    ).toBe(true);
  });
});

describe("MCPPane agent activity", () => {
  it("lists recorded agent requests with method, tool, result and duration", async () => {
    installBackend({
      servers: [makeServer()],
      tools: TOOLS,
      export: EXPORT,
      activity: {
        rows: [
          {
            ts: AS_OF,
            origin: "no origin header",
            method: "tools/call",
            tool: "showme_quote",
            ok: true,
            error_code: null,
            duration_ms: 12.5,
          },
          {
            ts: AS_OF,
            origin: "http://127.0.0.1:1420",
            method: "no/such",
            tool: null,
            ok: false,
            error_code: -32601,
            duration_ms: 0.4,
          },
        ],
        count: 2,
        cap: 200,
        as_of: AS_OF,
        scope: "Requests to this sidecar since it started.",
      },
    });
    render(<MCPPane code="MCP" />);
    fireEvent.click(await screen.findByRole("tab", { name: "Export" }));
    const table = await screen.findByRole("table", { name: "Agent requests" });
    expect(within(table).getByText("showme_quote")).toBeTruthy();
    expect(within(table).getByText("OK")).toBeTruthy();
    expect(within(table).getByText("Error -32601")).toBeTruthy();
    expect(within(table).getByText("12.5 ms")).toBeTruthy();
    expect(screen.getByText(/Tool arguments and tokens are not recorded/)).toBeTruthy();
  });

  it("says plainly when no agent has connected yet", async () => {
    installBackend({ servers: [makeServer()], tools: TOOLS, export: EXPORT });
    render(<MCPPane code="MCP" />);
    fireEvent.click(await screen.findByRole("tab", { name: "Export" }));
    expect(await screen.findByText(/No agent has called this server yet/)).toBeTruthy();
    expect(screen.queryByRole("table", { name: "Agent requests" })).toBeNull();
  });

  it("reads the activity log on the pane timer without a refresh button", async () => {
    installBackend({ servers: [makeServer()], tools: TOOLS, export: EXPORT });
    render(<MCPPane code="MCP" />);
    fireEvent.click(await screen.findByRole("tab", { name: "Export" }));
    await screen.findByText(/No agent has called this server yet/);
    expect(callsTo("GET", "/api/mcp/export/activity").length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByRole("button", { name: /refresh/i })).toBeNull();
  });
});

describe("MCPPane export saving", () => {
  it("locks the category checkboxes while a save is in flight so no change is lost", async () => {
    installBackend({ servers: [makeServer()], tools: TOOLS, export: EXPORT });
    const base = sidecarMock.getMockImplementation();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    sidecarMock.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/api/mcp/export" && init?.method === "PUT") await gate;
      return base?.(path, init);
    });
    render(<MCPPane code="MCP" />);
    fireEvent.click(await screen.findByRole("tab", { name: "Export" }));

    const equities = await screen.findByRole("checkbox", { name: /Equities/ });
    fireEvent.click(equities);
    await waitFor(() => expect(callsTo("PUT", "/api/mcp/export")).toHaveLength(1));
    const other = screen.getAllByRole("checkbox").find((box) => box !== equities);
    expect(other && (other as HTMLInputElement).disabled).toBe(true);
    release();
    await waitFor(() =>
      expect((screen.getAllByRole("checkbox")[0] as HTMLInputElement).disabled).toBe(false),
    );
  });
});

describe("MCPPane export functions", () => {
  const WITH_FUNCTIONS: McpExportStatus = {
    ...EXPORT,
    enabled_categories: ["equities"],
    categories: [{ id: "equities", label: "Equities", function_count: 2, enabled: true }],
    tool_count: 1,
    tools: ["showme_quote"],
    functions: [
      { code: "QUOTE", tool: "showme_quote", name: "Quote", category: "equities", disabled: false },
      { code: "HIST", tool: "showme_hist", name: "History", category: "equities", disabled: true },
    ],
    disabled_functions: ["HIST"],
  };

  it("keeps single functions hidden until the user asks for them", async () => {
    installBackend({ servers: [makeServer()], tools: TOOLS, export: WITH_FUNCTIONS });
    render(<MCPPane code="MCP" />);
    fireEvent.click(await screen.findByRole("tab", { name: "Export" }));
    expect(await screen.findByRole("button", { name: "Choose single functions" })).toBeTruthy();
    expect(screen.queryByRole("list", { name: "Exported functions" })).toBeNull();
  });

  it("switches one function off with a PUT carrying the disabled list", async () => {
    installBackend({ servers: [makeServer()], tools: TOOLS, export: WITH_FUNCTIONS });
    render(<MCPPane code="MCP" />);
    fireEvent.click(await screen.findByRole("tab", { name: "Export" }));
    fireEvent.click(await screen.findByRole("button", { name: "Choose single functions" }));

    const quote = await screen.findByRole("checkbox", { name: /Quote/ });
    expect((quote as HTMLInputElement).checked).toBe(true);
    fireEvent.click(quote);
    await waitFor(() => expect(callsTo("PUT", "/api/mcp/export")).toHaveLength(1));
    const [, init] = callsTo("PUT", "/api/mcp/export")[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ disabled_functions: ["HIST", "QUOTE"] });
  });

  it("switches a disabled function back on", async () => {
    installBackend({ servers: [makeServer()], tools: TOOLS, export: WITH_FUNCTIONS });
    render(<MCPPane code="MCP" />);
    fireEvent.click(await screen.findByRole("tab", { name: "Export" }));
    fireEvent.click(await screen.findByRole("button", { name: "Choose single functions" }));

    const history = await screen.findByRole("checkbox", { name: /History/ });
    expect((history as HTMLInputElement).checked).toBe(false);
    fireEvent.click(history);
    await waitFor(() => expect(callsTo("PUT", "/api/mcp/export")).toHaveLength(1));
    const [, init] = callsTo("PUT", "/api/mcp/export")[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({ disabled_functions: [] });
  });
});
