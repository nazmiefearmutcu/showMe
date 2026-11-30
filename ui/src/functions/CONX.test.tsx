/**
 * CONX pane: honest catalogue states, Test and Run wiring, and the stream inspector
 * empty state. useFunction is mocked per action so the test pins what the pane asks for.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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

describe("CONX switch, clone and feed", () => {
  it("loads a local file as reference data and hands its rows to the mapping sample", async () => {
    byAction.feed_fetch = {
      state: "ok",
      data: {
        status: "ok",
        source: "/data/prices.csv",
        kind: "file",
        data_mode: "reference",
        row_count: 1,
        columns: ["a"],
        rows: [{ a: "1" }],
        payload_text: '[{"a":"1"}]',
        as_of: "2026-11-30T00:00:00+00:00",
      },
    };
    render(<CONXPane code="CONX" />);
    fireEvent.click(screen.getByRole("tab", { name: "Mapping" }));
    fireEvent.change(screen.getByLabelText("Feed URL or file path"), {
      target: { value: "/data/prices.csv" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Load feed" }));
    expect(await screen.findByText("Reference file")).toBeTruthy();
    expect(calls.filter((c) => c.params.action === "feed_fetch").at(-1)?.params.source).toBe(
      "/data/prices.csv",
    );
    fireEvent.click(screen.getByRole("button", { name: "Use these rows as the sample" }));
    expect((screen.getByLabelText("Sample") as HTMLTextAreaElement).value).toBe('[{"a":"1"}]');
  });

  it("names the reason when a feed URL is refused, and loads nothing", async () => {
    byAction.feed_fetch = {
      state: "ok",
      data: {
        status: "input_error",
        reason: "Local network addresses are not fetched.",
        rows: [],
        row_count: 0,
        data_mode: null,
      },
    };
    render(<CONXPane code="CONX" />);
    fireEvent.click(screen.getByRole("tab", { name: "Mapping" }));
    fireEvent.change(screen.getByLabelText("Feed URL or file path"), {
      target: { value: "http://127.1/a.csv" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Load feed" }));
    expect(await screen.findByText("Local network addresses are not fetched.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Use these rows as the sample" })).toBeNull();
  });

  it("switches a connector off through set_enabled and then reads the catalogue again", async () => {
    byAction.set_enabled = (p) => ({
      state: "ok",
      data: {
        status: "ok",
        connector_id: p.connector_id,
        name: "coingecko",
        enabled: p.enabled,
      },
    });
    render(<CONXPane code="CONX" />);
    fireEvent.click(screen.getByRole("switch", { name: "coingecko switched on" }));
    const call = calls.filter((c) => c.params.action === "set_enabled").at(-1);
    expect(call?.params).toEqual({
      action: "set_enabled",
      connector_id: "crypto/coingecko",
      enabled: false,
    });
    expect(await screen.findByText("coingecko is switched off. Its tests and runs are paused.")).toBeTruthy();
    await waitFor(() => expect(refetchCounts.catalogue ?? 0).toBeGreaterThan(0));
  });

  it("shows a switched-off connector as switched off instead of its last outcome", () => {
    byAction.catalogue = {
      state: "ok",
      data: {
        status: "ok",
        counts: { total: 1 },
        rows: [{ ...catalogRows[0], enabled: false, status: "ready" }],
        groups: [],
        import_errors: [],
      },
    };
    render(<CONXPane code="CONX" />);
    expect(screen.getByRole("switch", { name: "coingecko switched off" })).toBeTruthy();
    // The KPI card is labelled "Ready" too, so only the status pills are checked.
    const pills = Array.from(document.querySelectorAll(".ds-pill")).map((p) => p.textContent);
    expect(pills).not.toContain("Ready");
    expect(pills).toContain("Switched off");
  });

  it("clones a probed connector with a fresh sequence number on every click", async () => {
    byAction.clone = (p) => ({
      state: "ok",
      data: {
        status: "ok",
        connector_id: "custom/coingecko-copy",
        name: "coingecko-copy",
        source_id: p.connector_id,
      },
    });
    render(<CONXPane code="CONX" />);
    fireEvent.click(screen.getByLabelText("Clone coingecko"));
    fireEvent.click(screen.getByLabelText("Clone coingecko"));
    const seqs = new Set(
      calls
        .filter((c) => c.params.action === "clone" && c.params.seq !== undefined)
        .map((c) => c.params.seq as number),
    );
    expect(seqs).toEqual(new Set([1, 2]));
    expect(
      await screen.findByText(/Cloned as custom\/coingecko-copy/),
    ).toBeTruthy();
  });

  it("offers no clone for a connector without a free probe", () => {
    render(<CONXPane code="CONX" />);
    expect(screen.queryByLabelText("Clone reddit")).toBeNull();
    expect(screen.getByLabelText("Clone coingecko")).toBeTruthy();
  });

  it("names the backend reason when a clone is refused", async () => {
    byAction.clone = {
      state: "ok",
      data: {
        status: "no_probe",
        reason: "Only a connector with a free probe can be cloned. This one has none.",
      },
    };
    render(<CONXPane code="CONX" />);
    fireEvent.click(screen.getByLabelText("Clone coingecko"));
    expect(
      await screen.findByText("Only a connector with a free probe can be cloned. This one has none."),
    ).toBeTruthy();
  });

  it("loads a feed into the sample only when the user chooses to use its rows", async () => {
    byAction.feed_fetch = (p) => ({
      state: "ok",
      data: {
        status: "ok",
        data_mode: "live",
        source: p.source,
        row_count: 2,
        as_of: "2026-11-29T10:00:00+00:00",
        payload_text: '[{"a":1},{"a":2}]',
        rows: [{ a: 1 }],
        columns: ["a"],
      },
    });
    render(<CONXPane code="CONX" />);
    fireEvent.click(screen.getByRole("tab", { name: "Mapping" }));
    fireEvent.change(screen.getByLabelText("Feed URL or file path"), {
      target: { value: "https://feeds.example.test/a.csv" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Load feed" }));
    expect(
      await screen.findByText(/2 rows from https:\/\/feeds\.example\.test\/a\.csv\./),
    ).toBeTruthy();
    expect(screen.getByLabelText("Sample")).toHaveProperty("value", "");
    fireEvent.click(screen.getByRole("button", { name: "Use these rows as the sample" }));
    expect((screen.getByLabelText("Sample") as HTMLTextAreaElement).value).toBe(
      '[{"a":1},{"a":2}]',
    );
  });

  it("says why a feed did not load", async () => {
    byAction.feed_fetch = {
      state: "ok",
      data: { status: "input_error", reason: "Only .csv, .json, .txt files can be read as a feed." },
    };
    render(<CONXPane code="CONX" />);
    fireEvent.click(screen.getByRole("tab", { name: "Mapping" }));
    fireEvent.change(screen.getByLabelText("Feed URL or file path"), {
      target: { value: "C:/tmp/tool.exe" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Load feed" }));
    expect(
      await screen.findByText("Only .csv, .json, .txt files can be read as a feed."),
    ).toBeTruthy();
  });
});

describe("CONX declared connectors", () => {
  const declared = {
    id: "nosql/redis",
    name: "redis",
    label: "Redis",
    category: "nosql",
    origin: "declared",
    driver: "redis",
    driver_installed: false,
    needs: ["SHOWME_REDIS_URL"],
    doc: "Key-value store.",
    key_required: true,
    key_env: "SHOWME_REDIS_URL",
    key_present: false,
    rate_limit: null,
    supported_kinds: [],
    mode: null,
    last_success_at: null,
    last_error: null,
    probe: false,
    endpoints: [],
    status: "no_key",
  };

  beforeEach(() => {
    byAction.catalogue = {
      state: "ok",
      data: {
        status: "ok",
        as_of: "2026-11-29T10:00:00+00:00",
        counts: { total: 1, no_key: 1 },
        rows: [declared],
        groups: [],
        import_errors: [],
      },
    };
  });

  it("lists a declared connector with its driver and offers a test, not 'No probe'", () => {
    render(<CONXPane code="CONX" />);
    expect(screen.getByText("Redis")).toBeTruthy();
    expect(screen.getByText(/driver redis \(not installed\)/)).toBeTruthy();
    expect(screen.queryByText("No probe")).toBeNull();
    expect(screen.getByLabelText("Test redis")).toBeTruthy();
  });

  it("sends the declared connector id to the backend test action", () => {
    render(<CONXPane code="CONX" />);
    fireEvent.click(screen.getByLabelText("Test redis"));
    const testCall = calls.filter((c) => c.params.action === "test").at(-1);
    expect(testCall?.params).toEqual({ action: "test", connector_id: "nosql/redis" });
  });

  it("offers no clone for a declared connector", () => {
    render(<CONXPane code="CONX" />);
    expect(screen.queryByLabelText("Clone redis")).toBeNull();
  });
});

describe("CONX sources (provider AdapterRegistry)", () => {
  const sourceRows = [
    {
      name: "binance",
      class_name: "BinanceAdapter",
      data_mode: "live_exchange",
      keyed: false,
      keyless: true,
      key_present: null,
      rate_limit: "10 req/s",
      status: "ready",
      last_success_at: "2026-11-29T09:00:00+00:00",
      last_error: null,
      enabled: true,
      catalogue_id: "providers/binance",
    },
    {
      name: "fred",
      class_name: "FredAdapter",
      data_mode: "not_configured",
      keyed: true,
      keyless: false,
      key_present: false,
      rate_limit: null,
      status: "no_key",
      last_success_at: null,
      last_error: null,
      enabled: false,
      catalogue_id: "macro/fred",
    },
  ];

  beforeEach(() => {
    byAction.sources = {
      state: "ok",
      data: {
        status: "ok",
        source: "AdapterRegistry (showme.providers)",
        as_of: "2026-11-30T10:00:00+00:00",
        counts: { total: 2, keyed: 1, keyless: 1, ready: 1, no_key: 1, disabled: 1 },
        sources: sourceRows,
      },
    };
  });

  it("asks for the registry only when the Sources tab is open and never shows a manual refresh", () => {
    render(<CONXPane code="CONX" />);
    expect(calls.filter((c) => c.params.action === "sources").at(-1)?.enabled).toBe(false);
    fireEvent.click(screen.getByRole("tab", { name: "Sources" }));
    const call = calls.filter((c) => c.params.action === "sources").at(-1);
    expect(call?.enabled).toBe(true);
    expect(call?.autoRefreshMs).toBe(30_000);
    expect(screen.queryByRole("button", { name: /refresh/i })).toBeNull();
  });

  it("lists each adapter with its own data mode, key state and last success", () => {
    render(<CONXPane code="CONX" />);
    fireEvent.click(screen.getByRole("tab", { name: "Sources" }));
    const grid = screen.getByLabelText("Provider sources");
    expect(grid.textContent).toContain("binance");
    expect(grid.textContent).toContain("Live, exchange");
    expect(grid.textContent).toContain("Keyless");
    expect(grid.textContent).toContain("Key missing");
    expect(grid.textContent).toContain("Not configured");
    expect(grid.textContent).toContain("Switched off");
    expect(screen.getByText("Keyed")).toBeTruthy();
  });

  it("shows the registry as a named state when it fails to load", () => {
    byAction.sources = { state: "error", error: new Error("registry offline") };
    render(<CONXPane code="CONX" />);
    fireEvent.click(screen.getByRole("tab", { name: "Sources" }));
    expect(screen.getByText("Sources unavailable")).toBeTruthy();
    expect(screen.getByText("registry offline")).toBeTruthy();
  });
});
