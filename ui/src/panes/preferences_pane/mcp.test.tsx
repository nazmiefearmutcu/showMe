/**
 * MCP servers preferences section. The sidecar is mocked; no process starts.
 *
 * Covers: the empty state, status and auto-start per server, saving the
 * auto-start choice as a PUT, the sidecar-down message, the keychain notice,
 * the link to the MCP pane, and the status re-read on its timer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { McpSection } from "./mcp";
import type { McpServer } from "@/lib/mcp";

vi.mock("@/lib/sidecar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sidecar")>();
  return {
    ...actual,
    sidecarFetch: vi.fn(() => Promise.reject(new Error("no sidecar in tests"))),
  };
});

import { sidecarFetch } from "@/lib/sidecar";

const sidecarMock = sidecarFetch as unknown as ReturnType<typeof vi.fn>;

function makeServer(overrides: Partial<McpServer> = {}): McpServer {
  const { runtime, ...rest } = overrides;
  return {
    id: "aaa111",
    name: "files",
    transport: "stdio",
    command: "npx",
    args: [],
    env: {},
    env_keys: [],
    url: "",
    headers: {},
    auto_start: false,
    enabled: true,
    created_at: "2026-11-01T00:00:00+00:00",
    updated_at: "2026-11-01T00:00:00+00:00",
    secret_storage: "keychain",
    ...rest,
    runtime: {
      status: "stopped",
      started_at: null,
      last_error: null,
      server_info: null,
      tool_count: null,
      log_lines: 0,
      as_of: "2026-11-29T10:00:00+00:00",
      ...runtime,
    },
  };
}

function listResponse(servers: McpServer[]) {
  return { servers, count: servers.length };
}

beforeEach(() => {
  sidecarMock.mockReset();
  window.location.hash = "#/preferences/mcp";
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.location.hash = "";
});

describe("McpSection", () => {
  it("explains the empty state when no server is registered", async () => {
    sidecarMock.mockResolvedValue(listResponse([]));
    render(<McpSection />);
    expect(await screen.findByText("No MCP servers yet")).toBeInTheDocument();
    expect(screen.queryByTestId("mcp-prefs-list")).toBeNull();
  });

  it("lists each server with its status and auto-start choice", async () => {
    sidecarMock.mockResolvedValue(
      listResponse([
        makeServer({
          id: "aaa111",
          name: "files",
          auto_start: true,
          runtime: { status: "running" } as McpServer["runtime"],
        }),
        makeServer({
          id: "bbb222",
          name: "web",
          transport: "http",
          url: "https://x.test/mcp",
          runtime: { status: "error", last_error: "boom" } as McpServer["runtime"],
        }),
      ]),
    );
    render(<McpSection />);
    const row = await screen.findByTestId("mcp-prefs-row-aaa111");
    expect(row).toHaveTextContent("files");
    expect(row).toHaveTextContent("Running");
    expect(
      within(row).getByRole("checkbox", { name: /Start when showMe opens/ }),
    ).toBeChecked();
    expect(screen.getByTestId("mcp-prefs-row-bbb222")).toHaveTextContent("Remote HTTP");
    expect(screen.getByTestId("mcp-prefs-row-bbb222")).toHaveTextContent(
      "Last error: boom",
    );
  });

  it("saves the auto-start choice with a PUT and re-reads the list", async () => {
    sidecarMock
      .mockResolvedValueOnce(listResponse([makeServer({ auto_start: false })]))
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce(listResponse([makeServer({ auto_start: true })]));
    render(<McpSection />);
    const box = await screen.findByRole("checkbox", { name: /Start when showMe opens/ });
    fireEvent.click(box);
    await waitFor(() =>
      expect(sidecarMock).toHaveBeenCalledWith(
        "/api/mcp/servers/aaa111",
        expect.objectContaining({
          method: "PUT",
          body: JSON.stringify({ auto_start: true }),
        }),
      ),
    );
    expect(await screen.findByRole("status")).toHaveTextContent(
      "files will start when showMe opens.",
    );
    await waitFor(() =>
      expect(
        screen.getByRole("checkbox", { name: /Start when showMe opens/ }),
      ).toBeChecked(),
    );
  });

  it("names the failure when saving the auto-start choice fails", async () => {
    sidecarMock
      .mockResolvedValueOnce(listResponse([makeServer({ auto_start: false })]))
      .mockRejectedValueOnce(new Error("registry locked"));
    render(<McpSection />);
    fireEvent.click(
      await screen.findByRole("checkbox", { name: /Start when showMe opens/ }),
    );
    expect(await screen.findByText(/Could not save: registry locked/)).toBeInTheDocument();
  });

  it("says plainly when the sidecar does not answer", async () => {
    sidecarMock.mockRejectedValue(new Error("connection refused"));
    render(<McpSection />);
    expect(await screen.findByTestId("mcp-prefs-error")).toHaveTextContent(
      "The sidecar did not answer, so MCP servers cannot be read (connection refused).",
    );
  });

  it("states the source and the time of the reading", async () => {
    sidecarMock.mockResolvedValue(listResponse([makeServer()]));
    render(<McpSection />);
    expect(await screen.findByTestId("mcp-prefs-source")).toHaveTextContent(
      "Source: local MCP registry.",
    );
    expect(screen.getByTestId("mcp-prefs-source")).toHaveTextContent("Checked");
  });

  it("shows the keychain notice for servers still holding secrets in the file", async () => {
    sidecarMock.mockResolvedValue(
      listResponse([makeServer({ id: "aaa111", secret_storage: "file_pending_keychain" })]),
    );
    render(<McpSection />);
    expect(await screen.findByTestId("mcp-prefs-keychain")).toHaveTextContent(
      "One server still keeps its secrets in the registry file",
    );
  });

  it("does not show the keychain notice when every secret is in the keychain", async () => {
    sidecarMock.mockResolvedValue(listResponse([makeServer()]));
    render(<McpSection />);
    await screen.findByTestId("mcp-prefs-list");
    expect(screen.queryByTestId("mcp-prefs-keychain")).toBeNull();
  });

  it("links to the MCP pane", async () => {
    sidecarMock.mockResolvedValue(listResponse([]));
    render(<McpSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Open MCP servers" }));
    expect(window.location.hash).toBe("#/fn/MCP");
  });

  it("re-reads the status on its timer without a refresh control", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    sidecarMock.mockResolvedValue(listResponse([makeServer()]));
    render(<McpSection />);
    await waitFor(() => expect(sidecarMock).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sidecarMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByRole("button", { name: /refresh/i })).toBeNull();
  });

  it("ignores an older status read that lands after a save", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let resolvePoll: (value: unknown) => void = () => {};
    sidecarMock
      .mockResolvedValueOnce(listResponse([makeServer({ auto_start: false })]))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePoll = resolve;
          }),
      )
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce(listResponse([makeServer({ auto_start: true })]));
    render(<McpSection />);
    const box = await screen.findByRole("checkbox", { name: /Start when showMe opens/ });
    await vi.advanceTimersByTimeAsync(5_000); // the poll starts and stays in flight
    fireEvent.click(box);
    await waitFor(() => expect(box).toBeChecked());
    resolvePoll(listResponse([makeServer({ auto_start: false })]));
    await vi.advanceTimersByTimeAsync(0);
    expect(box).toBeChecked();
  });

  it("says the statuses are from the last good reading when a later read fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    sidecarMock
      .mockResolvedValueOnce(listResponse([makeServer()]))
      .mockRejectedValue(new Error("connection refused"));
    render(<McpSection />);
    await screen.findByTestId("mcp-prefs-list");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await screen.findByTestId("mcp-prefs-error")).toBeInTheDocument();
    expect(screen.getByTestId("mcp-prefs-source")).toHaveTextContent(
      "The statuses above are from the last reading at",
    );
  });
});
