/**
 * CONX pane: honest catalogue states, Test and Run wiring, and the stream inspector
 * empty state. useFunction is mocked per action so the test pins what the pane asks for.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { CONXPane } from "./CONX";

const { byAction, calls } = vi.hoisted(() => ({
  byAction: {} as Record<string, { state: string; data?: unknown; error?: Error | null }>,
  calls: [] as {
    params: Record<string, unknown>;
    enabled: boolean | undefined;
    autoRefreshMs: unknown;
  }[],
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
    const slot = byAction[action] ?? { state: "idle", data: undefined, error: null };
    return {
      state: args.enabled === false ? "idle" : slot.state,
      // useFunction hands back a FunctionCallResult: the payload sits under `.data`.
      data:
        args.enabled === false || slot.data === undefined ? undefined : { data: slot.data },
      error: slot.error ?? undefined,
      refetch: vi.fn(),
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
    const hubCall = calls.filter((c) => c.params.action === "stream_topics").at(-1);
    expect(hubCall?.autoRefreshMs).toBe(1000);
  });
});
