/**
 * CONX pane: honest catalogue states, Test and Run wiring, and the stream inspector
 * empty state. useFunction is mocked per action so the test pins what the pane asks for.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { downloadCsv } from "@/viz";
import { CONXPane } from "./CONX";

type Slot = { state: string; data?: unknown; error?: Error | null };

const { byAction, calls, refetchCounts } = vi.hoisted(() => ({
  // A slot is a fixed answer, or a function of the call's params (for the wizard steps).
  byAction: {} as Record<
    string,
    { state: string; data?: unknown; error?: Error | null } | ((p: Record<string, unknown>) => unknown)
  >,
  calls: [] as {
    params: Record<string, unknown>;
    enabled: boolean | undefined;
    autoRefreshMs: unknown;
  }[],
  refetchCounts: {} as Record<string, number>,
}));

vi.mock("@/viz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/viz")>()),
  downloadCsv: vi.fn(() => true),
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: {
    params?: Record<string, unknown>;
    enabled?: boolean;
    autoRefreshMs?: unknown;
  }) => {
    const action = String(args.params?.action ?? "");
    calls.push({
      params: args.params ?? {},
      enabled: args.enabled,
      autoRefreshMs: args.autoRefreshMs,
    });
    const entry = byAction[action];
    const slot: Slot =
      typeof entry === "function"
        ? (entry(args.params ?? {}) as Slot)
        : (entry ?? { state: "idle", data: undefined, error: null });
    return {
      state: args.enabled === false ? "idle" : slot.state,
      // useFunction hands back a FunctionCallResult: the payload sits under `.data`.
      data:
        args.enabled === false || slot.data === undefined ? undefined : { data: slot.data },
      error: slot.error ?? undefined,
      refetch: () => {
        refetchCounts[action] = (refetchCounts[action] ?? 0) + 1;
      },
    };
  },
}));

const catalogRows = [
  {
    id: "crypto/coingecko",
    name: "coingecko",
    category: "crypto",
    origin: "data_sources",
    key_required: false,
    key_env: null,
    key_present: null,
    rate_limit: "1 req/s",
    supported_kinds: ["QUOTE"],
    mode: null,
    last_success_at: null,
    last_error: null,
    probe: true,
    endpoints: [
      {
        id: "simple_price",
        label: "Simple price",
        doc: "Spot price.",
        params: { ids: "bitcoin" },
        needs_key: false,
      },
    ],
    status: "not_observed",
  },
  {
    id: "macro/fred",
    name: "fred",
    category: "macro",
    origin: "data_sources",
    key_required: true,
    key_env: "FRED_API_KEY",
    key_present: false,
    rate_limit: null,
    supported_kinds: ["ECON_SERIES"],
    mode: null,
    last_success_at: null,
    last_error: null,
    probe: true,
    endpoints: [
      {
        id: "series_observations",
        label: "Series",
        doc: "Observations.",
        params: { series_id: "DGS10" },
        needs_key: true,
      },
    ],
    status: "no_key",
  },
  {
    id: "alt/reddit",
    name: "reddit",
    category: "alt",
    origin: "data_sources",
    key_required: false,
    key_env: null,
    key_present: null,
    rate_limit: null,
    supported_kinds: [],
    mode: null,
    last_success_at: null,
    last_error: null,
    probe: false,
    endpoints: [],
    status: "not_observed",
  },
];

beforeEach(() => {
  calls.length = 0;
  for (const key of Object.keys(refetchCounts)) delete refetchCounts[key];
  for (const key of Object.keys(byAction)) delete byAction[key];
  byAction.catalogue = {
    state: "ok",
    data: {
      status: "ok",
      as_of: "2026-11-29T10:00:00+00:00",
      counts: {
        total: 3,
        ready: 0,
        no_key: 1,
        error: 0,
        not_observed: 2,
        keyless: 2,
        probe: 2,
      },
      rows: catalogRows,
      groups: [],
      import_errors: [],
    },
  };
});

afterEach(() => {
  cleanup();
});

describe("CONX catalogue", () => {
  it("lists every connector with its key state and no 'ready' claim before a success", () => {
    render(<CONXPane code="CONX" />);
    expect(screen.getByText("coingecko")).toBeTruthy();
    expect(screen.getByText("Needs FRED_API_KEY")).toBeTruthy();
    // The KPI card and the connector's status pill both read "Key missing".
    expect(screen.getAllByText("Key missing").length).toBeGreaterThan(1);
    // No connector is marked Ready before a call succeeded (the KPI card label is not a claim).
    const pills = Array.from(document.querySelectorAll(".ds-pill")).map(
      (p) => p.textContent,
    );
    expect(pills).not.toContain("Ready");
  });

  it("filters the catalogue by search text", () => {
    render(<CONXPane code="CONX" />);
    fireEvent.change(screen.getByLabelText("Search connectors"), {
      target: { value: "reddit" },
    });
    expect(screen.getByText("reddit")).toBeTruthy();
    expect(screen.queryByText("coingecko")).toBeNull();
  });

  it("asks the backend to test only the chosen connector", () => {
    render(<CONXPane code="CONX" />);
    fireEvent.click(screen.getByLabelText("Test coingecko"));
    const testCall = calls.filter((c) => c.params.action === "test").at(-1);
    expect(testCall?.params).toEqual({ action: "test", connector_id: "crypto/coingecko" });
    expect(testCall?.autoRefreshMs).toBe(false);
  });

  it("explains a connector without a probe instead of offering a test", () => {
    render(<CONXPane code="CONX" />);
    expect(screen.getByText("No probe")).toBeTruthy();
    expect(screen.queryByLabelText("Test reddit")).toBeNull();
  });

  it("shows an unavailable catalogue as a state, not as an empty table", () => {
    byAction.catalogue = {
      state: "error",
      data: undefined,
      error: new Error("backend down"),
    };
    render(<CONXPane code="CONX" />);
    expect(screen.getByText("Catalogue unavailable")).toBeTruthy();
    expect(screen.getByText("backend down")).toBeTruthy();
  });
});

describe("CONX run", () => {
  it("sends the chosen connector, endpoint and parsed params", () => {
    render(<CONXPane code="CONX" />);
    fireEvent.click(screen.getByRole("tab", { name: "Run" }));
    fireEvent.change(screen.getByLabelText("Connector"), {
      target: { value: "crypto/coingecko" },
    });
    fireEvent.click(screen.getByText("Run endpoint"));
    const runCall = calls.filter((c) => c.params.action === "run").at(-1);
    expect(runCall?.params).toEqual({
      action: "run",
      connector_id: "crypto/coingecko",
      endpoint: "simple_price",
      params: { ids: "bitcoin" },
    });
  });

  it("rejects malformed parameters before any request", () => {
    render(<CONXPane code="CONX" />);
    fireEvent.click(screen.getByRole("tab", { name: "Run" }));
    fireEvent.change(screen.getByLabelText("Connector"), {
      target: { value: "crypto/coingecko" },
    });
    fireEvent.change(screen.getByLabelText("Parameters"), { target: { value: "{broken" } });
    fireEvent.click(screen.getByText("Run endpoint"));
    expect(screen.getByRole("alert").textContent).toContain("not valid JSON");
    expect(calls.some((c) => c.params.action === "run" && c.params.connector_id)).toBe(
      false,
    );
  });
});

describe("CONX data hub", () => {
  it("names a hub that has not started instead of showing an empty table", () => {
    byAction.stream_topics = {
      state: "ok",
      data: {
        status: "hub_not_running",
        channels: [],
        reason: "The stream hub has not started in this session.",
      },
    };
    render(<CONXPane code="CONX" />);
    fireEvent.click(screen.getByRole("tab", { name: "Data hub" }));
    expect(screen.getByText("Hub not running")).toBeTruthy();
    // The hub follows the live policy: a pane interval would be clamped to 10 s by useFunction.
    const hubCall = calls.filter((c) => c.params.action === "stream_topics").at(-1);
    expect(hubCall?.autoRefreshMs).toBeUndefined();
  });

  it("refreshes the catalogue on a slow cadence and never polls the environment", () => {
    render(<CONXPane code="CONX" />);
    const catalogueCall = calls.filter((c) => c.params.action === "catalogue").at(-1);
    expect(catalogueCall?.autoRefreshMs).toBe(30_000);
    fireEvent.click(screen.getByRole("tab", { name: "Environment" }));
    const envCall = calls.filter((c) => c.params.action === "python_env").at(-1);
    expect(envCall?.autoRefreshMs).toBe(false);
  });

  it("exports a partial run with a note and keeps object cells as JSON text", () => {
    byAction.run = {
      state: "ok",
      data: {
        status: "ok",
        rows: [{ bitcoin: { usd: 1 } }],
        columns: ["bitcoin"],
        count: 500,
        rows_truncated: true,
        source: "https://api.example.test",
        as_of: "2026-11-29T10:00:00+00:00",
      },
    };
    render(<CONXPane code="CONX" />);
    fireEvent.click(screen.getByRole("tab", { name: "Run" }));
    fireEvent.change(screen.getByLabelText("Connector"), { target: { value: "crypto/coingecko" } });
    fireEvent.click(screen.getByRole("button", { name: "Run endpoint" }));
    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    expect(downloadCsv).toHaveBeenCalledWith(
      "conx-crypto-coingecko",
      ["bitcoin"],
      [['{"usd":1}']],
      expect.objectContaining({ note: "preview only: the first 1 of 500 rows" }),
    );
  });

  it("reads the dataset list again after a save so the new dataset is listed", () => {
    // Fixed payload objects: a fresh object per render would look like new data to the pane.
    const needsMapping = {
      status: "needs_mapping",
      fields: [{ path: "price", type: "number" }],
      rows: [],
      columns: [],
      row_count: 1,
    };
    const mapped = {
      status: "ok",
      columns: ["Price"],
      rows: [{ Price: 1 }],
      row_count: 1,
      stats: { Price: { filled: 1, missing: 0, coerce_failed: 0 } },
    };
    byAction.map_preview = (params) =>
      params.mapping ? { state: "ok", data: mapped } : { state: "ok", data: needsMapping };
    byAction.inspect = {
      state: "ok",
      data: { status: "ok", candidates: [{ path: "", count: 1, keys: ["price"] }] },
    };
    byAction.save_dataset = {
      state: "ok",
      data: {
        status: "saved",
        dataset: {
          id: "prices-1",
          name: "Prices",
          saved_at: "2026-11-29T10:00:00+00:00",
          row_count: 1,
          truncated: false,
          columns: ["Price"],
        },
      },
    };
    byAction.list_datasets = { state: "ok", data: { status: "ok", datasets: [] } };
    render(<CONXPane code="CONX" />);
    fireEvent.click(screen.getByRole("tab", { name: "Mapping" }));
    fireEvent.change(screen.getByLabelText("Sample"), { target: { value: '[{"price":1}]' } });
    fireEvent.click(screen.getByRole("button", { name: "Read sample" }));
    fireEvent.click(screen.getByRole("button", { name: "Next: fields" }));
    fireEvent.click(screen.getByRole("button", { name: "Next: preview" }));
    fireEvent.click(screen.getByRole("button", { name: "Next: save" }));
    fireEvent.change(screen.getByLabelText("Dataset name"), { target: { value: "Prices" } });
    fireEvent.click(screen.getByRole("button", { name: "Save dataset" }));
    expect(refetchCounts.list_datasets ?? 0).toBeGreaterThan(0);
    expect(screen.getByText(/It is listed below/)).toBeTruthy();
  });
});
