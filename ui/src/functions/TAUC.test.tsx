/**
 * TAUC pane — render-contract + data-honesty tests.
 *
 * The backend TAUC function lists Treasury auctions either from the live
 * TreasuryDirect adapter or from an honest, source-labelled calendar model.
 * These tests pin:
 *
 *  - the load states (loading / error / empty / ok) render;
 *  - rows render date-sorted with a correct totals strip;
 *  - the horizon segmented control changes the fetch params (persisted);
 *  - the window control toggles upcoming/recent params;
 *  - security-type chips filter rows and recompute totals;
 *  - a MODEL payload renders a prominent "NOT live TreasuryDirect" note,
 *    a live payload does not.
 *
 * `useFunction` is mocked via a mutable shared state (GEX pattern) plus a
 * `lastParams` capture so tests can assert the params the pane passes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { TAUCPane } from "./TAUC";

/* ── useFunction mock ──────────────────────────────────────────────── */

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown; sources?: string[]; elapsed_ms?: number };
  error?: Error | null;
}

const mockFn: MockFnState = { state: "idle", data: undefined, error: null };

function setMockFn(next: MockFnState) {
  mockFn.state = next.state;
  mockFn.data = next.data;
  mockFn.error = next.error ?? null;
}

let lastParams: Record<string, unknown> | undefined;

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { code: string; params?: Record<string, unknown> }) => {
    lastParams = args.params;
    return {
      state: mockFn.state,
      data: mockFn.data,
      error: mockFn.error,
      refetch: vi.fn(),
    };
  },
}));

/* ── fixtures: 3 auctions, 2 types, deliberately unsorted dates ────── */

function auctionRow(overrides: Record<string, unknown>) {
  return {
    auction_date: "2026-09-08T00:00:00",
    issue_date: "2026-09-10T00:00:00",
    security_type: "Bill",
    security_term: "13-Week",
    term: "13-Week",
    offering_amount: "92000000000",
    cusip: "912797VG9",
    reopening: "Yes",
    high_yield: "",
    bid_to_cover: "",
    ...overrides,
  };
}

const FIXTURE_ROWS = [
  // Out of order on purpose — the pane must sort by auction date.
  auctionRow({
    auction_date: "2026-09-10T00:00:00",
    security_type: "Note",
    security_term: "10-Year",
    term: "10-Year",
    offering_amount: "39000000000",
    cusip: "91282CRF0",
    reopening: "Yes",
  }),
  auctionRow({
    security_type: "Bill",
    security_term: "13-Week",
    term: "13-Week",
    offering_amount: "92000000000",
    cusip: "912797VG9",
    reopening: "No",
  }),
  auctionRow({
    auction_date: "2026-09-09T00:00:00",
    security_term: "6-Week",
    term: "6-Week",
    offering_amount: "75000000000",
    cusip: "912797UL9",
    reopening: "No",
  }),
];

const BY_TYPE = [
  { security_type: "Bill", count: 2, total_offering: 167e9 },
  { security_type: "Note", count: 1, total_offering: 39e9 },
];

function payloadWith(sourceMode: string) {
  return {
    data: {
      data: {
        status: "ok",
        rows: FIXTURE_ROWS,
        n: 3,
        by_type: BY_TYPE,
        horizon_days: 30,
        summary: {
          action: "upcoming",
          horizon_days: 30,
          auctions: 3,
          source_mode: sourceMode,
          security_filter: "all",
        },
      },
      sources: [sourceMode],
      elapsed_ms: 12,
    },
  };
}

/* ── tests ─────────────────────────────────────────────────────────── */

beforeEach(() => {
  setMockFn({ state: "idle", data: undefined });
  lastParams = undefined;
  if (typeof localStorage !== "undefined") localStorage.clear();
});
afterEach(() => {
  cleanup();
});

describe("TAUC pane — load states", () => {
  it("renders a skeleton while loading", () => {
    setMockFn({ state: "loading", data: undefined });
    const { container } = render(<TAUCPane code="TAUC" />);
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
  });

  it("renders the error state with the error message", () => {
    setMockFn({
      state: "error",
      data: undefined,
      error: new Error("sidecar exploded"),
    });
    render(<TAUCPane code="TAUC" />);
    expect(screen.getByText(/sidecar exploded/i)).toBeInTheDocument();
  });

  it("renders the empty state when no auctions are returned", () => {
    setMockFn({
      state: "ok",
      data: { data: { status: "ok", rows: [], summary: {} } },
    });
    render(<TAUCPane code="TAUC" />);
    expect(screen.getByText(/No auctions returned/i)).toBeInTheDocument();
  });

  it("does not assert an empty calendar when TreasuryDirect rows are missing", () => {
    setMockFn({
      state: "ok",
      data: { data: { status: "ok", rows: [], summary: { source_mode: "treasurydirect" } } },
    });
    render(<TAUCPane code="TAUC" />);
    expect(screen.getByText(/TreasuryDirect returned no upcoming auction rows/i)).toBeInTheDocument();
    expect(screen.queryByText(/No upcoming Treasury auctions/i)).toBeNull();
  });

  it("shows the backend reason when a security filter removed every fetched row", () => {
    setMockFn({
      state: "ok",
      data: {
        data: {
          status: "empty",
          rows: [],
          reason:
            "TreasuryDirect returned 1 upcoming auction row(s) in the 30-day upcoming window, but none match security_type='bill'.",
          summary: { source_mode: "treasurydirect", auctions: 0 },
        },
      },
    });
    render(<TAUCPane code="TAUC" />);
    expect(screen.getByText(/but none match security_type/i)).toBeInTheDocument();
    expect(screen.queryByText(/returned no upcoming auction rows/i)).toBeNull();
  });

  it("renders rows + totals when ok", () => {
    setMockFn({ state: "ok", ...payloadWith("treasurydirect") });
    const { container } = render(<TAUCPane code="TAUC" />);
    // All three auctions visible.
    expect(container.textContent).toContain("13-Week");
    expect(container.textContent).toContain("6-Week");
    expect(container.textContent).toContain("10-Year");
    // Sorted by auction date ascending.
    const text = container.textContent ?? "";
    expect(text.indexOf("2026-09-08")).toBeGreaterThan(-1);
    expect(text.indexOf("2026-09-08")).toBeLessThan(text.indexOf("2026-09-09"));
    expect(text.indexOf("2026-09-09")).toBeLessThan(text.indexOf("2026-09-10"));
    // Totals strip: 3 auctions, $206.0B offering.
    expect(screen.getByText("$206.0B")).toBeInTheDocument();
    expect(container.textContent).toContain("3 auctions");
    expect(container.textContent).toContain("$206.0B");
  });
});

describe("TAUC pane — controls drive fetch params", () => {
  it("fetches with the default 30d upcoming window", () => {
    setMockFn({ state: "ok", ...payloadWith("treasurydirect") });
    render(<TAUCPane code="TAUC" />);
    expect(lastParams).toEqual({ action: "upcoming", horizon_days: 30 });
  });

  it("changes horizon_days when the horizon segment is clicked", () => {
    setMockFn({ state: "ok", ...payloadWith("treasurydirect") });
    render(<TAUCPane code="TAUC" />);
    fireEvent.click(screen.getByRole("button", { name: "14d" }));
    expect(lastParams?.horizon_days).toBe(14);
  });

  it("switches to recent when the window segment is clicked", () => {
    setMockFn({ state: "ok", ...payloadWith("treasurydirect") });
    render(<TAUCPane code="TAUC" />);
    fireEvent.click(screen.getByRole("button", { name: "Recent" }));
    expect(lastParams?.action).toBe("recent");
  });
});

describe("TAUC pane — type filter chips", () => {
  it("renders one chip per type with counts, plus All", () => {
    setMockFn({ state: "ok", ...payloadWith("treasurydirect") });
    render(<TAUCPane code="TAUC" />);
    expect(screen.getByRole("button", { name: "Bill 2" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Note 1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "All 3" })).toBeInTheDocument();
  });

  it("filters rows and recomputes totals when a type chip is clicked", () => {
    setMockFn({ state: "ok", ...payloadWith("treasurydirect") });
    const { container } = render(<TAUCPane code="TAUC" />);
    fireEvent.click(screen.getByRole("button", { name: "Bill 2" }));
    // Note row is gone, Bill rows remain.
    expect(container.textContent).not.toContain("10-Year");
    expect(container.textContent).toContain("13-Week");
    expect(container.textContent).toContain("6-Week");
    // Totals recomputed: 2 auctions, $167.0B.
    expect(container.textContent).toContain("2 auctions");
    expect(container.textContent).toContain("$167.0B");
    // Chip is pressed; returning to All restores the full table.
    expect(
      screen.getByRole("button", { name: "Bill 2" }).getAttribute("aria-pressed"),
    ).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "All 3" }));
    expect(container.textContent).toContain("10-Year");
    expect(container.textContent).toContain("3 auctions");
  });
});

describe("TAUC pane — data honesty", () => {
  it("renders a prominent model note for non-treasurydirect payloads", () => {
    setMockFn({ state: "ok", ...payloadWith("treasury_auction_model") });
    render(<TAUCPane code="TAUC" />);
    expect(screen.getByText(/NOT live TreasuryDirect/i)).toBeInTheDocument();
    expect(screen.getByText(/rows come from the/i)).toBeInTheDocument();
  });

  it("does NOT render the model note for a live payload", () => {
    setMockFn({ state: "ok", ...payloadWith("treasurydirect") });
    render(<TAUCPane code="TAUC" />);
    expect(screen.queryByText(/NOT live TreasuryDirect/i)).toBeNull();
    expect(screen.getByText(/LIVE TREASURYDIRECT/i)).toBeInTheDocument();
  });
});

/* ── Results, Prices and Fiscal Data views ─────────────────────────── */

const TREASURY_RESULTS_HREF = "https://www.treasurydirect.gov/auctions/auction-query/";

function resultsPayload() {
  return {
    data: {
      status: "ok",
      rows: [
        auctionRow({
          auction_date: "2026-11-20T00:00:00",
          security_type: "Bill",
          security_term: "13-Week",
          term: "13-Week",
          cusip: "912797AA1",
          high_yield: "3.650",
          bid_to_cover: "3.00",
        }),
        auctionRow({
          auction_date: "2026-11-25T00:00:00",
          security_type: "Bill",
          security_term: "26-Week",
          term: "26-Week",
          cusip: "912797BB2",
          high_yield: "3.600",
          bid_to_cover: "2.60",
        }),
        auctionRow({
          auction_date: "2026-11-26T00:00:00",
          security_type: "Note",
          security_term: "10-Year",
          term: "10-Year",
          cusip: "91282CCC3",
          high_yield: "",
          bid_to_cover: "",
        }),
      ],
      summary: { action: "recent", horizon_days: 30, auctions: 3, source_mode: "treasurydirect" },
    },
    sources: ["treasurydirect"],
    elapsed_ms: 9,
  };
}

describe("TAUC pane — Results view", () => {
  it("fetches recent auctions and groups results by security type", () => {
    setMockFn({ state: "ok", data: resultsPayload() });
    render(<TAUCPane code="TAUC" />);
    fireEvent.click(screen.getByRole("button", { name: "Results" }));
    expect(lastParams).toEqual({ action: "recent", horizon_days: 30 });
    const bill = screen.getByRole("region", { name: "Bill results" });
    expect(bill.textContent).toContain("Bill · 2 results");
    // Mean of 3.00 and 2.60 bid-to-cover is 2.80x.
    expect(bill.textContent).toContain("avg bid-to-cover 2.80x");
    expect(bill.textContent).toContain("3.650%");
    // The Note auction has no result yet and is not listed as a result.
    expect(screen.queryByRole("region", { name: "Note results" })).toBeNull();
  });

  it("links each result row to TreasuryDirect", () => {
    setMockFn({ state: "ok", data: resultsPayload() });
    render(<TAUCPane code="TAUC" />);
    fireEvent.click(screen.getByRole("button", { name: "Results" }));
    const links = screen.getAllByRole("link", { name: /TreasuryDirect results for/ });
    expect(links).toHaveLength(2);
    for (const link of links) {
      expect(link.getAttribute("href")).toBe(TREASURY_RESULTS_HREF);
      expect(link.getAttribute("rel")).toContain("noopener");
    }
  });

  it("says when no auction in the window has published results", () => {
    const payload = resultsPayload();
    payload.data.rows = payload.data.rows.slice(2);
    setMockFn({ state: "ok", data: payload });
    render(<TAUCPane code="TAUC" />);
    fireEvent.click(screen.getByRole("button", { name: "Results" }));
    expect(screen.getByText(/No results published yet/i)).toBeInTheDocument();
  });
});

function pricesPayload() {
  return {
    data: {
      status: "ok",
      action: "prices",
      tenors: ["1 Mo", "2 Yr", "10 Yr"],
      n: 2,
      gaps: 1,
      as_of: "2026-11-27",
      horizon_days: 7,
      rows: [
        { date: "2026-11-24", gap: false, "1 Mo": 3.71, "2 Yr": 3.5, "10 Yr": 4.4 },
        { date: "2026-11-25", gap: true, "1 Mo": null, "2 Yr": null, "10 Yr": null },
        { date: "2026-11-27", gap: false, "1 Mo": 3.7, "2 Yr": 3.51, "10 Yr": 4.41 },
      ],
      summary: { action: "prices", source_mode: "ustreasury_yield_curve" },
    },
    sources: ["ustreasury"],
    elapsed_ms: 4,
  };
}

describe("TAUC pane — Prices view", () => {
  it("fetches the daily par yield table for the chosen horizon", () => {
    setMockFn({ state: "ok", data: pricesPayload() });
    render(<TAUCPane code="TAUC" />);
    fireEvent.click(screen.getByRole("button", { name: "Prices" }));
    expect(lastParams).toEqual({ action: "prices", horizon_days: 30 });
  });

  it("renders the par yields with a gap row shown as dashes", () => {
    setMockFn({ state: "ok", data: pricesPayload() });
    const { container } = render(<TAUCPane code="TAUC" />);
    fireEvent.click(screen.getByRole("button", { name: "Prices" }));
    expect(screen.getByText("4.40")).toBeInTheDocument();
    const gapRow = screen.getByText("2026-11-25").closest("tr");
    expect(gapRow).not.toBeNull();
    expect(gapRow?.textContent).toContain("gap");
    expect(gapRow?.textContent?.match(/—/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    expect(container.textContent).toContain("Gaps are never interpolated");
  });

  it("shows the unavailable reason when the yield curve did not answer", () => {
    setMockFn({
      state: "ok",
      data: {
        data: {
          status: "provider_unavailable",
          rows: [],
          reason: "US Treasury daily yield curve did not answer (ustreasury: RuntimeError: down).",
        },
        sources: [],
      },
    });
    render(<TAUCPane code="TAUC" />);
    fireEvent.click(screen.getByRole("button", { name: "Prices" }));
    expect(screen.getByText("Yield curve unavailable")).toBeInTheDocument();
    expect(screen.getByText(/did not answer \(ustreasury/)).toBeInTheDocument();
  });
});

function fiscalPayload(dataset: "debt" | "interest") {
  if (dataset === "debt") {
    return {
      data: {
        status: "ok",
        action: "fiscal",
        dataset: "debt_to_the_penny",
        dataset_label: "Debt to the Penny",
        value_label: "Total public debt outstanding",
        unit: "USD",
        as_of: "2026-11-25",
        from_date: "2025-11-29",
        rows: [
          { record_date: "2026-11-24", category: null, value: 38000000000000, debt_held_public: 30e12, intragov_hold: null },
          { record_date: "2026-11-25", category: null, value: 38100000000000, debt_held_public: 30.1e12, intragov_hold: 8e12 },
        ],
      },
      sources: ["treasury_fiscal_data"],
      elapsed_ms: 15,
    };
  }
  return {
    data: {
      status: "ok",
      action: "fiscal",
      dataset: "interest_expense",
      dataset_label: "Interest expense",
      value_label: "Interest expense",
      unit: "USD millions",
      as_of: "2026-10-31",
      from_date: "2025-11-29",
      rows: [{ record_date: "2026-10-31", category: "Bills", value: 12345.6 }],
    },
    sources: ["treasury_fiscal_data"],
    elapsed_ms: 15,
  };
}

describe("TAUC pane — Fiscal Data view", () => {
  it("fetches the Debt to the penny dataset over the fixed look-back", () => {
    setMockFn({ state: "ok", data: fiscalPayload("debt") });
    render(<TAUCPane code="TAUC" />);
    fireEvent.click(screen.getByRole("button", { name: "Fiscal Data" }));
    expect(lastParams).toEqual({ action: "fiscal", dataset: "debt_to_the_penny", horizon_days: 365 });
    // Latest value appears in the KPI card and in the newest table row.
    expect(screen.getAllByText("$38.10T").length).toBeGreaterThan(0);
    expect(screen.getByText("Held by public")).toBeInTheDocument();
  });

  it("switches the dataset selector and shows interest expense in millions", () => {
    setMockFn({ state: "ok", data: fiscalPayload("interest") });
    render(<TAUCPane code="TAUC" />);
    fireEvent.click(screen.getByRole("button", { name: "Fiscal Data" }));
    fireEvent.click(screen.getByRole("button", { name: "Interest expense" }));
    expect(lastParams).toEqual({ action: "fiscal", dataset: "interest_expense", horizon_days: 365 });
    expect(screen.getByText("Bills")).toBeInTheDocument();
    // 12345.6 million USD is shown scaled to USD, not as the raw millions figure.
    expect(screen.getAllByText("$12.3B").length).toBeGreaterThan(0);
  });

  it("names the reason when Fiscal Data did not answer, with no rows", () => {
    setMockFn({
      state: "ok",
      data: {
        data: {
          status: "provider_unavailable",
          rows: [],
          reason: "Fiscal Data did not answer (treasury_direct: AdapterError: timeout).",
        },
        sources: [],
      },
    });
    render(<TAUCPane code="TAUC" />);
    fireEvent.click(screen.getByRole("button", { name: "Fiscal Data" }));
    expect(screen.getByText("Fiscal Data unavailable")).toBeInTheDocument();
    expect(screen.getByText(/did not answer \(treasury_direct/)).toBeInTheDocument();
  });
});

describe("TAUC pane — review fixes (Fiscal caption, truncation, coverage)", () => {
  it("names the category of the newest interest-expense row in the KPI caption", () => {
    setMockFn({ state: "ok", data: fiscalPayload("interest") });
    render(<TAUCPane code="TAUC" />);
    fireEvent.click(screen.getByRole("button", { name: "Fiscal Data" }));
    expect(screen.getByText("Bills · 2026-10-31")).toBeInTheDocument();
  });

  it("says when the Fiscal Data answer was cut at the record cap", () => {
    const base = fiscalPayload("interest");
    setMockFn({
      state: "ok",
      data: {
        ...base,
        data: {
          ...base.data,
          truncated: true,
          truncation_note: "Only the newest 500 records are shown. Older records are not shown.",
        },
      },
    });
    render(<TAUCPane code="TAUC" />);
    fireEvent.click(screen.getByRole("button", { name: "Fiscal Data" }));
    expect(screen.getByText(/Only the newest 500 records are shown/)).toBeInTheDocument();
  });

  it("shows the coverage reason for a prices window the feed did not fully return", () => {
    const base = pricesPayload();
    setMockFn({
      state: "ok",
      data: {
        ...base,
        data: {
          ...base.data,
          reason: "The feed covered 2026 only; 3 weekday(s) of the window fall in a year it did not return and are not shown.",
        },
      },
    });
    render(<TAUCPane code="TAUC" />);
    fireEvent.click(screen.getByRole("button", { name: "Prices" }));
    expect(screen.getByText(/are not shown/)).toBeInTheDocument();
  });
});
