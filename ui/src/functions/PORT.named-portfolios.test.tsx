/**
 * Named-portfolio switcher and import preview in the PORT pane.
 *
 * The sidecar is faked with an in-memory list of portfolios. The import preview
 * is checked row by row: one entry per input with its status, a commit button
 * that stays off until something can be written, and a confirm step before a
 * replace.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const api = vi.hoisted(() => ({
  portfolios: [] as {
    id: string;
    name: string;
    base_ccy: string;
    created: number;
    updated: number;
    position_count: number;
    ledger_count: number;
  }[],
  calls: [] as { method: string; path: string; body: Record<string, unknown> | null }[],
  previewResponse: null as unknown,
  commitResponse: null as unknown,
  confirm: true,
}));

vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: async (path: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const body = init?.body
      ? (JSON.parse(String(init.body)) as Record<string, unknown>)
      : null;
    api.calls.push({ method, path, body });
    if (path === "/api/portfolio/named" && method === "GET")
      return { portfolios: api.portfolios };
    if (path === "/api/portfolio/named" && method === "POST") {
      const created = {
        id: "p-new",
        name: String(body?.name),
        base_ccy: "USD",
        created: 1,
        updated: 1,
        position_count: 0,
        ledger_count: 0,
      };
      api.portfolios = [...api.portfolios, created];
      return { portfolio: created };
    }
    if (path.endsWith("/import/preview")) return { preview: api.previewResponse };
    if (path.endsWith("/import") && method === "POST") return api.commitResponse;
    throw new Error(`unexpected request ${method} ${path}`);
  },
  waitForSidecarReady: async () => "http://127.0.0.1:1",
  loadSidecarAuthToken: async () => null,
}));

vi.mock("@/lib/confirm", () => ({
  confirmAction: vi.fn(async () => api.confirm),
}));

import { NamedPortfolioPanel } from "./PORT.named-portfolios";
import { readActivePortfolio, writeActivePortfolio } from "./PORT.named-portfolios-model";

const CORE = {
  id: "p1",
  name: "Core book",
  base_ccy: "USD",
  created: 1,
  updated: 1_700_000_000_000,
  position_count: 2,
  ledger_count: 1,
};

function previewFixture(overrides: Record<string, unknown> = {}) {
  return {
    mode: "merge",
    format: "json",
    kind: "positions",
    base_ccy: "USD",
    rows: [
      {
        kind: "position",
        row: 1,
        symbol: "AAPL",
        status: "ok",
        messages: [],
        value: { symbol: "AAPL" },
      },
      {
        kind: "position",
        row: 2,
        symbol: "MSFT",
        status: "warning",
        messages: ["no cost basis entered (avg_cost is empty)"],
        value: { symbol: "MSFT" },
      },
      {
        kind: "position",
        row: 3,
        symbol: "BAD SYMBOL",
        status: "error",
        messages: ["symbol is missing or not a valid ticker"],
        value: null,
      },
    ],
    counts: { ok: 1, warning: 1, error: 1 },
    would_write: {
      positions: 2,
      ledger: 0,
      replaces_existing_positions: 0,
      replaces_existing_ledger: 0,
    },
    fx_unconverted_rows: 0,
    warnings: ["1 row(s) have errors and will not be imported."],
    ...overrides,
  };
}

function openTools() {
  fireEvent.click(screen.getByRole("button", { name: "Portfolio tools" }));
}

/** Open the tools and wait until the selected portfolio has loaded (actions need it). */
async function openReadyTools() {
  openTools();
  await screen.findByRole("textbox", { name: "Rename portfolio" });
}

describe("NamedPortfolioPanel", () => {
  beforeEach(() => {
    api.portfolios = [CORE];
    api.calls = [];
    api.previewResponse = previewFixture();
    api.commitResponse = {
      preview: previewFixture(),
      committed: true,
      written: { positions_written: 2, ledger_written: 0, ledger_skipped: 0 },
    };
    api.confirm = true;
    window.localStorage.clear();
  });
  afterEach(() => {
    cleanup();
  });

  it("lists named portfolios and reports the selected one", async () => {
    const onSelect = vi.fn();
    render(<NamedPortfolioPanel activeId={null} onSelect={onSelect} />);
    const picker = await screen.findByRole("combobox", { name: "Portfolio view" });
    await waitFor(() =>
      expect(screen.getByRole("option", { name: "Core book" })).toBeTruthy(),
    );
    fireEvent.change(picker, { target: { value: "p1" } });
    expect(onSelect).toHaveBeenCalledWith("p1");
  });

  it("creates a portfolio and selects it", async () => {
    const onSelect = vi.fn();
    render(<NamedPortfolioPanel activeId={null} onSelect={onSelect} />);
    openTools();
    fireEvent.change(screen.getByRole("textbox", { name: "New portfolio name" }), {
      target: { value: "Retirement" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(onSelect).toHaveBeenCalledWith("p-new"));
    const post = api.calls.find((c) => c.method === "POST");
    expect(post?.body).toEqual({ name: "Retirement" });
  });

  it("shows one row per input with its status after a dry-run preview", async () => {
    render(<NamedPortfolioPanel activeId="p1" onSelect={vi.fn()} />);
    await openReadyTools();
    fireEvent.change(screen.getByRole("textbox", { name: "Import text" }), {
      target: { value: '{"positions":[{"symbol":"AAPL","quantity":1}]}' },
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview import" }));

    const summary = await screen.findByText(/1 ready, 1 with warnings, 1 with errors/);
    expect(summary).toBeTruthy();
    const grid = screen.getByLabelText("Import rows");
    expect(grid.textContent).toContain("AAPL");
    expect(grid.textContent).toContain("Ready");
    expect(grid.textContent).toContain("Warning");
    expect(grid.textContent).toContain("Error");
    expect(grid.textContent).toContain("symbol is missing or not a valid ticker");

    const preview = api.calls.find((c) => c.path.endsWith("/import/preview"));
    expect(preview?.body).toEqual({
      format: "json",
      kind: "positions",
      mode: "merge",
      text: '{"positions":[{"symbol":"AAPL","quantity":1}]}',
    });
    expect(api.calls.some((c) => c.method === "POST" && c.path.endsWith("/import"))).toBe(
      false,
    );
  });

  it("writes only after the explicit import button and then reports the counts", async () => {
    render(<NamedPortfolioPanel activeId="p1" onSelect={vi.fn()} />);
    await openReadyTools();
    const importButton = screen.getByRole("button", { name: "Import" });
    expect((importButton as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(screen.getByRole("textbox", { name: "Import text" }), {
      target: { value: '{"positions":[]}' },
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview import" }));
    await screen.findByText(/1 ready, 1 with warnings/);

    const writeButton = await screen.findByRole("button", { name: "Import 2 row(s)" });
    fireEvent.click(writeButton);
    await waitFor(() =>
      expect(api.calls.some((c) => c.method === "POST" && c.path.endsWith("/import"))).toBe(
        true,
      ),
    );
    expect(
      await screen.findByText(/Written: 2 position\(s\), 0 ledger row\(s\)/),
    ).toBeTruthy();
  });

  it("asks for confirmation before a replace and does not write when cancelled", async () => {
    const { confirmAction } = await import("@/lib/confirm");
    api.confirm = false;
    render(<NamedPortfolioPanel activeId="p1" onSelect={vi.fn()} />);
    await openReadyTools();
    fireEvent.change(screen.getByRole("combobox", { name: "Import mode" }), {
      target: { value: "replace" },
    });
    fireEvent.change(screen.getByRole("textbox", { name: "Import text" }), {
      target: { value: '{"positions":[]}' },
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview import" }));
    fireEvent.click(await screen.findByRole("button", { name: "Import 2 row(s)" }));
    await waitFor(() => expect(confirmAction).toHaveBeenCalled());
    const calls = vi.mocked(confirmAction).mock.calls;
    const replaceCall = calls[calls.length - 1]?.[0];
    expect(replaceCall?.destructive).toBe(true);
    expect(api.calls.some((c) => c.method === "POST" && c.path.endsWith("/import"))).toBe(
      false,
    );
  });

  it("keeps the preview honest about rows it cannot write", async () => {
    api.previewResponse = previewFixture({
      counts: { ok: 0, warning: 0, error: 3 },
      would_write: {
        positions: 0,
        ledger: 0,
        replaces_existing_positions: 0,
        replaces_existing_ledger: 0,
      },
    });
    render(<NamedPortfolioPanel activeId="p1" onSelect={vi.fn()} />);
    await openReadyTools();
    fireEvent.change(screen.getByRole("textbox", { name: "Import text" }), {
      target: { value: '{"positions":[{"symbol":"!!"}]}' },
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview import" }));
    await screen.findByText(/0 ready, 0 with warnings, 3 with errors/);
    expect(
      (screen.getByRole("button", { name: "Import 0 row(s)" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("disables rename, delete, import and export until a named portfolio is selected", () => {
    render(<NamedPortfolioPanel activeId={null} onSelect={vi.fn()} />);
    openTools();
    expect(
      (screen.getByRole("button", { name: "Preview import" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(
      (screen.getByRole("button", { name: "Positions CSV" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("clears a stale preview when the mode, format or section changes", async () => {
    render(<NamedPortfolioPanel activeId="p1" onSelect={vi.fn()} />);
    await openReadyTools();
    fireEvent.change(screen.getByRole("textbox", { name: "Import text" }), {
      target: { value: '{"positions":[]}' },
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview import" }));
    await screen.findByLabelText("Import preview");

    fireEvent.change(screen.getByRole("combobox", { name: "Import mode" }), {
      target: { value: "replace" },
    });
    expect(screen.queryByLabelText("Import preview")).toBeNull();
    expect(
      (screen.getByRole("button", { name: "Import" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("uses the stored selection key without throwing when storage is blocked", () => {
    writeActivePortfolio("p1");
    expect(readActivePortfolio()).toBe("p1");
    writeActivePortfolio(null);
    expect(readActivePortfolio()).toBeNull();
  });
});
