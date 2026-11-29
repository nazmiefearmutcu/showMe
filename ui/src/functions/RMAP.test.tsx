/**
 * RMAP pane — load states, graph filtering, selection, honesty labels.
 *
 * The backend builds nodes and edges from existing sources. These tests pin:
 *  - the loading, error, provider-unavailable, not-applicable and empty states;
 *  - the relationship chips hide and restore the matching nodes;
 *  - selecting a node shows its source, as-of date and a button that opens
 *    the related function;
 *  - supply-chain rows carry an APPROXIMATE badge and missing numbers show a
 *    dash, never zero;
 *  - a failing source is named in the footer with its reason.
 *
 * useFunction is mocked so each test drives one branch. NetworkGraph is
 * replaced by a stub that lists its nodes as buttons (canvas does not run in jsdom).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { RMAPPane } from "./RMAP";

/* ── useFunction mock ──────────────────────────────────────────────── */

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown; sources?: string[]; elapsed_ms?: number } | undefined;
  error?: Error | null;
}

const mockFn: MockFnState = { state: "idle", data: undefined, error: null };

function setMockFn(next: MockFnState) {
  mockFn.state = next.state;
  mockFn.data = next.data;
  mockFn.error = next.error ?? null;
}

interface CapturedArgs {
  code?: string;
  symbol?: string;
  enabled?: boolean;
}

let lastArgs: CapturedArgs | null = null;

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: CapturedArgs) => {
    lastArgs = args;
    return {
      state: mockFn.state,
      data: mockFn.data,
      error: mockFn.error,
      refetch: vi.fn(),
    };
  },
}));

const navigateMock = vi.fn();
vi.mock("@/lib/palette-actions", () => ({
  navigateToFunction: (code: string, symbol?: string) => navigateMock(code, symbol),
}));

vi.mock("@/shell/SymbolBar", () => ({ SymbolBar: () => null }));

// Canvas does not run in jsdom: the stub lists nodes as buttons and reports
// the props the pane passes in, so the tests can assert on them.
let lastGraphProps: {
  nodes: { id: string; label: string; type: string }[];
  edges: { source: string; type: string }[];
} | null = null;
vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return {
    ...actual,
    NetworkGraph: (props: {
      nodes: { id: string; label: string; type: string }[];
      edges: { source: string; type: string }[];
      onSelect?: (id: string) => void;
    }) => {
      lastGraphProps = { nodes: props.nodes, edges: props.edges };
      return (
        <div data-testid="rmap-graph-stub">
          {props.nodes.map((n) => (
            <button key={n.id} type="button" onClick={() => props.onSelect?.(n.id)}>
              {n.label}
            </button>
          ))}
        </div>
      );
    },
  };
});

/* ── fixtures ──────────────────────────────────────────────────────── */

function okPayload() {
  return {
    data: {
      sources: ["yfinance", "sec_edgar"],
      elapsed_ms: 812,
      data: {
        status: "partial",
        reason: "Not shown: Peers (RV). Each source names its own reason in source_status.",
        center: { id: "company:AAPL", label: "AAPL", type: "company" },
        nodes: [
          {
            id: "company:AAPL",
            label: "AAPL",
            type: "company",
            weight: 3,
            sublabel: "Subject",
          },
          {
            id: "holder:VANGUARD GROUP",
            label: "Vanguard Group",
            type: "holder",
            sublabel: "holds",
          },
          { id: "officer:TIM COOK", label: "Tim Cook", type: "officer", sublabel: "CEO" },
          {
            id: "supplier:FOUNDRY LTD",
            label: "Foundry Ltd",
            type: "supplier",
            sublabel: "supplier",
          },
          {
            id: "event:8-K 2026-10-30",
            label: "8-K 2026-10-30",
            type: "event",
            sublabel: "8-K",
          },
        ],
        edges: [
          {
            source: "holder:VANGUARD GROUP",
            target: "company:AAPL",
            type: "holder",
            label: "holds",
            provenance: "yfinance",
            as_of: "2026-09-30",
            approximate: false,
            metrics: {
              holder_type: "institutional",
              shares: 1.3e9,
              pct_outstanding: 0.086,
            },
          },
          {
            source: "officer:TIM COOK",
            target: "company:AAPL",
            type: "officer",
            label: "CEO",
            provenance: "yfinance",
            as_of: "2026-11-20T12:00:00+00:00",
            approximate: false,
            metrics: {},
          },
          {
            source: "supplier:FOUNDRY LTD",
            target: "company:AAPL",
            type: "supplier",
            label: "supplier",
            provenance: "SPLC (10-K text mining)",
            as_of: "2026-10-30",
            approximate: true,
            metrics: { disclosed_pct: null, confidence: 0.6 },
          },
          {
            source: "event:8-K 2026-10-30",
            target: "company:AAPL",
            type: "event",
            label: "8-K",
            provenance: "SEC EDGAR",
            as_of: "2026-10-30",
            approximate: false,
            metrics: { form: "8-K", accession: "0000320193-26-000100" },
          },
        ],
        rows: [
          {
            type: "holder",
            name: "Vanguard Group",
            relation: "holds",
            source: "yfinance",
            as_of: "2026-09-30",
            approximate: false,
            metrics: { shares: 1.3e9 },
          },
          {
            type: "supplier",
            name: "Foundry Ltd",
            relation: "supplier",
            source: "SPLC (10-K text mining)",
            as_of: "2026-10-30",
            approximate: true,
            metrics: {},
          },
        ],
        source_status: [
          {
            key: "holders",
            label: "Holders (HDS)",
            status: "ok",
            count: 1,
            total: 1,
            as_of: "2026-09-30",
            sources: ["yfinance"],
            reason: null,
          },
          {
            key: "officers",
            label: "Officers (DES, FORM4)",
            status: "ok",
            count: 1,
            total: 1,
            sources: ["yfinance"],
            reason: null,
          },
          {
            key: "peers",
            label: "Peers (RV)",
            status: "provider_unavailable",
            count: 0,
            total: 0,
            sources: [],
            reason: "yfinance refdata returned no multiples.",
          },
          {
            key: "supply_chain",
            label: "Supply chain (SPLC, approximate)",
            status: "ok",
            count: 1,
            total: 1,
            sources: ["sec_edgar"],
            reason: null,
          },
          {
            key: "events",
            label: "Filings and events (SEC EDGAR)",
            status: "ok",
            count: 1,
            total: 1,
            sources: ["sec_edgar"],
            reason: null,
          },
        ],
        as_of: "2026-11-29T10:00:00+00:00",
      },
    },
  };
}

beforeEach(() => {
  lastArgs = null;
  lastGraphProps = null;
  navigateMock.mockReset();
  window.localStorage.removeItem("showme.rmap.view");
});

afterEach(() => {
  cleanup();
  setMockFn({ state: "idle", data: undefined, error: null });
});

/* ── load states ───────────────────────────────────────────────────── */

describe("RMAP pane — load states", () => {
  it("passes the symbol to the function call", () => {
    setMockFn({ state: "loading" });
    render(<RMAPPane code="RMAP" symbol="AAPL" />);
    expect(lastArgs?.code).toBe("RMAP");
    expect(lastArgs?.symbol).toBe("AAPL");
    expect(lastArgs?.enabled).toBe(true);
  });

  it("shows a skeleton while loading", () => {
    setMockFn({ state: "loading" });
    const { container } = render(<RMAPPane code="RMAP" symbol="AAPL" />);
    expect(container.querySelector(".ds-skeleton, [class*='skeleton']")).not.toBeNull();
  });

  it("shows the error state with the message", () => {
    setMockFn({ state: "error", error: new Error("sidecar down") });
    render(<RMAPPane code="RMAP" symbol="AAPL" />);
    expect(screen.getByText("Function error")).toBeTruthy();
    expect(screen.getByText("sidecar down")).toBeTruthy();
  });

  it("names the missing sources and their reasons when the provider is unavailable", () => {
    setMockFn({
      state: "ok",
      data: {
        data: {
          status: "provider_unavailable",
          reason: "Not shown: Holders (HDS), Peers (RV).",
          nodes: [{ id: "company:AAPL", label: "AAPL", type: "company" }],
          edges: [],
          rows: [],
          source_status: [
            {
              key: "holders",
              label: "Holders (HDS)",
              status: "provider_unavailable",
              count: 0,
              reason: "yfinance down",
            },
            {
              key: "peers",
              label: "Peers (RV)",
              status: "provider_unavailable",
              count: 0,
              reason: "no peer set",
            },
          ],
        },
      },
    });
    render(<RMAPPane code="RMAP" symbol="AAPL" />);
    expect(screen.getByText("Relationship sources unavailable")).toBeTruthy();
    expect(screen.getByText("Holders (HDS): yfinance down")).toBeTruthy();
    expect(screen.getByText("Peers (RV): no peer set")).toBeTruthy();
    expect(screen.queryByTestId("rmap-graph-stub")).toBeNull();
  });

  it("explains crypto and other non-equity symbols as not applicable", () => {
    setMockFn({
      state: "ok",
      data: {
        data: {
          status: "not_applicable",
          reason: "RMAP covers equities and ETFs, not crypto.",
          nodes: [],
          edges: [],
          rows: [],
          source_status: [],
        },
      },
    });
    render(<RMAPPane code="RMAP" symbol="BTC" />);
    expect(screen.getByText("Not applicable")).toBeTruthy();
    expect(screen.getByText("RMAP covers equities and ETFs, not crypto.")).toBeTruthy();
  });

  it("shows an empty state when only the subject node came back", () => {
    setMockFn({
      state: "ok",
      data: {
        data: {
          status: "empty",
          reason: "No holder rows.",
          nodes: [{ id: "company:AAPL", label: "AAPL", type: "company" }],
          edges: [],
          rows: [],
          source_status: [],
        },
      },
    });
    render(<RMAPPane code="RMAP" symbol="AAPL" />);
    expect(screen.getByText("No relationships returned")).toBeTruthy();
  });
});

/* ── populated pane ────────────────────────────────────────────────── */

describe("RMAP pane — graph, chips and selection", () => {
  it("renders the subject with every counterparty and shows the approximate note", () => {
    setMockFn({ state: "ok", ...okPayload() });
    render(<RMAPPane code="RMAP" symbol="AAPL" />);

    expect(screen.getByTestId("rmap-graph-stub")).toBeTruthy();
    const labels = lastGraphProps?.nodes.map((n) => n.label) ?? [];
    expect(labels).toEqual(
      expect.arrayContaining([
        "AAPL",
        "Vanguard Group",
        "Tim Cook",
        "Foundry Ltd",
        "8-K 2026-10-30",
      ]),
    );
    expect(
      screen.getByText("Supply-chain edges and sector-map peers are approximate."),
    ).toBeTruthy();
  });

  it("hides and restores a relationship group with its chip", () => {
    setMockFn({ state: "ok", ...okPayload() });
    render(<RMAPPane code="RMAP" symbol="AAPL" />);

    const holdersChip = screen.getByRole("button", { name: /Holders/ });
    expect(holdersChip.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(holdersChip);
    expect(holdersChip.getAttribute("aria-pressed")).toBe("false");
    expect(lastGraphProps?.nodes.map((n) => n.label)).not.toContain("Vanguard Group");
    expect(lastGraphProps?.edges.some((e) => e.type === "holder")).toBe(false);

    fireEvent.click(holdersChip);
    expect(lastGraphProps?.nodes.map((n) => n.label)).toContain("Vanguard Group");
  });

  it("shows the source, as-of date and a related-function button for a selected node", () => {
    setMockFn({ state: "ok", ...okPayload() });
    render(<RMAPPane code="RMAP" symbol="AAPL" />);

    fireEvent.click(screen.getByRole("button", { name: "Vanguard Group" }));
    const panel = screen.getByRole("complementary", { name: "Selected relationship" });
    expect(within(panel).getByText("yfinance")).toBeTruthy();
    expect(within(panel).getByText("2026-09-30")).toBeTruthy();

    fireEvent.click(within(panel).getByRole("button", { name: "Open HDS" }));
    expect(navigateMock).toHaveBeenCalledWith("HDS", "AAPL");
  });

  it("opens the peer's own symbol when a peer node is selected", () => {
    const payload = okPayload();
    payload.data.data.nodes.push({
      id: "peer:MSFT",
      label: "MSFT",
      type: "peer",
      sublabel: "peer",
    });
    payload.data.data.edges.push({
      source: "peer:MSFT",
      target: "company:AAPL",
      type: "peer",
      label: "peer",
      provenance: "RV (finnhub)",
      as_of: "2026-11-20T12:00:00+00:00",
      approximate: false,
      metrics: {},
    });
    setMockFn({ state: "ok", ...payload });
    render(<RMAPPane code="RMAP" symbol="AAPL" />);

    fireEvent.click(screen.getByRole("button", { name: "MSFT" }));
    fireEvent.click(screen.getByRole("button", { name: "Open RV for MSFT" }));
    expect(navigateMock).toHaveBeenCalledWith("RV", "MSFT");
  });

  it("flags supply-chain edges APPROXIMATE and shows a dash for a missing disclosed percent", () => {
    setMockFn({ state: "ok", ...okPayload() });
    render(<RMAPPane code="RMAP" symbol="AAPL" />);

    fireEvent.click(screen.getByRole("button", { name: "Foundry Ltd" }));
    const panel = screen.getByRole("complementary", { name: "Selected relationship" });
    expect(within(panel).getByText("APPROXIMATE")).toBeTruthy();
    expect(within(panel).getByText("Disclosed %")).toBeTruthy();
    expect(within(panel).getByText("—")).toBeTruthy();
  });

  it("switches to the table view with one row per relationship and a Basis column", () => {
    setMockFn({ state: "ok", ...okPayload() });
    render(<RMAPPane code="RMAP" symbol="AAPL" />);

    fireEvent.click(screen.getByRole("button", { name: "TABLE" }));
    const table = screen.getByRole("table", { name: "Relationship rows" });
    expect(within(table).getByText("Vanguard Group")).toBeTruthy();
    expect(within(table).getByText("Foundry Ltd")).toBeTruthy();
    expect(within(table).getAllByText("APPROXIMATE").length).toBe(1);
  });

  it("names each source in the footer with its status and count", () => {
    setMockFn({ state: "ok", ...okPayload() });
    render(<RMAPPane code="RMAP" symbol="AAPL" />);

    const group = screen.getByRole("group", { name: "Sources" });
    expect(within(group).getByText("Holders (HDS) · 1")).toBeTruthy();
    expect(within(group).getByText("Peers (RV) · provider unavailable")).toBeTruthy();
  });
});

describe("RMAP pane — review fixes", () => {
  it("opens CACT only for an 8-K event and offers no related function for a 10-K", () => {
    const payload = okPayload();
    payload.data.data.nodes.push({
      id: "event:10-K 2026-10-01",
      label: "10-K 2026-10-01",
      type: "event",
      sublabel: "10-K",
    });
    payload.data.data.edges.push({
      source: "event:10-K 2026-10-01",
      target: "company:AAPL",
      type: "event",
      label: "10-K",
      provenance: "SEC EDGAR",
      as_of: "2026-10-01",
      approximate: false,
      metrics: { form: "10-K", accession: "0000320193-26-000001" },
    });
    setMockFn({ state: "ok", ...payload });
    render(<RMAPPane code="RMAP" symbol="AAPL" />);

    fireEvent.click(screen.getByRole("button", { name: "10-K 2026-10-01" }));
    const panel = screen.getByRole("complementary", { name: "Selected relationship" });
    expect(within(panel).queryByRole("button", { name: /^Open/ })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "8-K 2026-10-30" }));
    fireEvent.click(within(panel).getByRole("button", { name: "Open CACT" }));
    expect(navigateMock).toHaveBeenCalledWith("CACT", "AAPL");
  });

  it("shows the fiscal year a supply-chain share was disclosed for", () => {
    const payload = okPayload();
    (payload.data.data.edges[2] as { metrics: unknown }).metrics = {
      disclosed_pct: 12.5,
      fiscal_year: 2026,
      confidence: 0.6,
    };
    setMockFn({ state: "ok", ...payload });
    render(<RMAPPane code="RMAP" symbol="AAPL" />);

    fireEvent.click(screen.getByRole("button", { name: "Foundry Ltd" }));
    const panel = screen.getByRole("complementary", { name: "Selected relationship" });
    expect(within(panel).getByText("Fiscal year")).toBeTruthy();
    expect(within(panel).getByText("2026")).toBeTruthy();
    expect(within(panel).getByText("12.50%")).toBeTruthy();
  });

  it("shows each non-ok source's reason in the footer, not only its status", () => {
    setMockFn({ state: "ok", ...okPayload() });
    render(<RMAPPane code="RMAP" symbol="AAPL" />);

    const group = screen.getByRole("group", { name: "Sources" });
    expect(within(group).getByText("Peers (RV): yfinance refdata returned no multiples.")).toBeTruthy();
    expect(within(group).queryByText(/Holders \(HDS\):/)).toBeNull();
  });

  it("keeps two rows that share a name and type as separate table rows", () => {
    const payload = okPayload();
    payload.data.data.rows.push({
      type: "holder",
      name: "Vanguard Group",
      relation: "holds",
      source: "yfinance",
      as_of: "2026-06-30",
      approximate: false,
      metrics: {},
    });
    setMockFn({ state: "ok", ...payload });
    render(<RMAPPane code="RMAP" symbol="AAPL" />);

    fireEvent.click(screen.getByRole("button", { name: "TABLE" }));
    const table = screen.getByRole("table", { name: "Relationship rows" });
    expect(within(table).getAllByText("Vanguard Group").length).toBe(2);
  });

  it("labels approximate basis honestly and never claims every edge is filed", () => {
    setMockFn({ state: "ok", ...okPayload() });
    render(<RMAPPane code="RMAP" symbol="AAPL" />);
    expect(screen.queryByText("Filed or reported")).toBeNull();
    expect(screen.getByText("Supply-chain edges and sector-map peers are approximate.")).toBeTruthy();
  });
});
