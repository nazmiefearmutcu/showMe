/**
 * COT pane — state, honesty and control tests.
 *
 * `useFunction` is mocked per call: the search call carries a `query` param, the
 * report call carries `market`. Payloads follow the backend contract in cot.py.
 * Pins:
 *  - a gap (null net) renders as an em dash, never as zero;
 *  - provider outage, unpublished market and invalid input each render an honest state;
 *  - the stale cache banner names the report date it shows;
 *  - the report call sends market, report type and lookback; the search call sends the query;
 *  - the Sentiment tab carries the bias, the percentile and the sample size;
 *  - no manual Refresh button is rendered.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { COTPane } from "./COT";

interface CallState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown; sources?: string[]; warnings?: string[] } | undefined;
  error?: Error | null;
}

const reportCall: CallState = { state: "idle", data: undefined };
const searchCall: CallState = { state: "idle", data: undefined };
const seen: { report?: Record<string, unknown>; search?: Record<string, unknown> } = {};

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params?: Record<string, unknown>; enabled?: boolean }) => {
    const isSearch = args.params !== undefined && "query" in args.params;
    if (isSearch) seen.search = { ...args, enabled: args.enabled };
    else seen.report = { ...args };
    const call = isSearch ? searchCall : reportCall;
    return {
      state: call.state,
      data: call.data,
      error: call.error ?? null,
      refetch: vi.fn(),
    };
  },
}));

const ROW_LATEST = {
  date: "2026-11-17",
  market: "GOLD - COMMODITY EXCHANGE INC.",
  commodity: "GOLD",
  open_interest: 400000,
  open_interest_chg: 1500,
  commercial_long: 180000,
  commercial_short: 150000,
  commercial_net: 30000,
  commercial_net_chg: -2000,
  speculative_long: 120000,
  speculative_short: 40000,
  speculative_net: 80000,
  speculative_net_chg: 4000,
  nonreportable_long: null,
  nonreportable_short: null,
  nonreportable_net: null,
  spread: null,
  commercial_net_pctl: 62.5,
  speculative_net_pctl: 90,
  open_interest_pctl: 40,
};

const ROW_PREV = {
  ...ROW_LATEST,
  date: "2026-11-10",
  commercial_net: 32000,
  commercial_net_chg: null,
  speculative_net: 76000,
  speculative_net_chg: null,
};

function okPayload(overrides: Record<string, unknown> = {}) {
  return {
    status: "ok",
    reason: null,
    mode: "report",
    report_type: "disaggregated",
    report_label: "Disaggregated (futures only)",
    lookback: "3Y",
    market: { code: "088691", name: "GOLD - COMMODITY EXCHANGE INC.", commodity: "GOLD" },
    as_of: "2026-11-17",
    history: [ROW_PREV, ROW_LATEST],
    latest: ROW_LATEST,
    sentiment: {
      commercial: {
        net: 30000,
        net_change: -2000,
        percentile: 62.5,
        sample_weeks: 156,
        window_weeks: 156,
        bias: "net long",
        reading: "contrarian neutral",
      },
      speculative: {
        net: 80000,
        net_change: 4000,
        percentile: 90,
        sample_weeks: 156,
        window_weeks: 156,
        bias: "net long, crowded long end",
        reading: "trend bullish",
      },
      open_interest: {
        value: 400000,
        change: 1500,
        percentile: 40,
        sample_weeks: 156,
        window_weeks: 156,
      },
      history_weeks: 2,
      note: null,
    },
    source: "CFTC Public Reporting (Socrata 72hh-3qpy), Disaggregated (futures only)",
    cache_state: "fresh",
    percentile_window_weeks: 156,
    not_published: false,
    next_actions: [],
    ...overrides,
  };
}

function setReport(
  state: CallState["state"],
  payload?: Record<string, unknown>,
  error?: Error,
) {
  reportCall.state = state;
  reportCall.data = payload === undefined ? undefined : { data: payload, sources: [] };
  reportCall.error = error ?? null;
}

function setSearch(state: CallState["state"], payload?: Record<string, unknown>) {
  searchCall.state = state;
  searchCall.data = payload === undefined ? undefined : { data: payload, sources: [] };
  searchCall.error = null;
}

beforeEach(() => {
  setReport("idle");
  setSearch("idle");
  seen.report = undefined;
  seen.search = undefined;
  try {
    window.localStorage.clear();
  } catch {
    /* storage unavailable in this environment */
  }
});

afterEach(() => {
  cleanup();
});

describe("COT pane — report states", () => {
  it("shows a skeleton and no table while the report loads", () => {
    setReport("loading");
    render(<COTPane code="COT" />);
    expect(screen.queryByRole("grid")).toBeNull();
    expect(screen.queryByText("Report date")).toBeNull();
  });

  it("renders the weekly table with the source and as-of in the footer", () => {
    setReport("ok", okPayload());
    render(<COTPane code="COT" />);
    expect(screen.getByText("Report date")).toBeTruthy();
    expect(screen.getAllByText("2026-11-17").length).toBeGreaterThan(0);
    expect(screen.getByText(/Socrata 72hh-3qpy/)).toBeTruthy();
    expect(screen.getByText("as of")).toBeTruthy();
  });

  it("shows a gap as an em dash, never as zero", () => {
    setReport(
      "ok",
      okPayload({
        history: [{ ...ROW_LATEST, commercial_net: null, commercial_net_chg: null }],
        latest: { ...ROW_LATEST, commercial_net: null },
        sentiment: {
          ...(okPayload().sentiment as Record<string, unknown>),
          commercial: {
            net: null,
            net_change: null,
            percentile: null,
            sample_weeks: 1,
            window_weeks: 156,
            bias: "insufficient history",
            reading: "contrarian: not computed",
          },
        },
      }),
    );
    render(<COTPane code="COT" />);
    const grid = screen.getByRole("grid");
    const cells = within(grid).getAllByRole("cell");
    const texts = cells.map((c) => c.textContent ?? "");
    expect(texts.some((t) => t === "—")).toBe(true);
    expect(texts.includes("0")).toBe(false);
  });

  it("names an unreachable provider with the reason and renders no table", () => {
    setReport("ok", {
      status: "provider_unavailable",
      reason: "CFTC public reporting API unreachable or invalid: timeout",
      history: [],
      latest: null,
      sentiment: null,
    });
    render(<COTPane code="COT" />);
    expect(screen.getByText("CFTC data unavailable")).toBeTruthy();
    expect(screen.getByText(/timeout/)).toBeTruthy();
    expect(screen.queryByRole("grid")).toBeNull();
  });

  it("says a market is not published in the chosen report, not that it is zero", () => {
    setReport("ok", {
      status: "empty",
      reason:
        "Contract 088691 is not published in the Traders in Financial Futures (futures only) report.",
      not_published: true,
      history: [],
      latest: null,
      sentiment: null,
    });
    render(<COTPane code="COT" />);
    expect(screen.getByText("Not published in this report")).toBeTruthy();
    expect(screen.queryByRole("grid")).toBeNull();
  });

  it("explains invalid input without calling it data", () => {
    setReport("ok", {
      status: "input_error",
      reason: "The market code must be 4 to 8 letters or digits.",
      history: [],
    });
    render(<COTPane code="COT" />);
    expect(screen.getByText("Check the selection")).toBeTruthy();
  });

  it("names the cached report date when the CFTC API is down and a stale cache is served", () => {
    setReport("ok", okPayload({ cache_state: "stale" }));
    render(<COTPane code="COT" />);
    const note = screen.getByRole("status");
    expect(note.textContent).toContain("2026-11-17");
    expect(note.textContent).toContain("cached report");
  });

  it("renders no manual Refresh button", () => {
    setReport("ok", okPayload());
    render(<COTPane code="COT" />);
    expect(screen.queryByRole("button", { name: /refresh/i })).toBeNull();
  });
});

describe("COT pane — requests", () => {
  it("sends market, report type and lookback to the report call with the defaults", () => {
    setReport("ok", okPayload());
    render(<COTPane code="COT" />);
    expect(seen.report?.params).toEqual({
      market: "088691",
      report_type: "disaggregated",
      lookback: "3Y",
    });
  });

  it("changing the report type sends the new report type", () => {
    setReport("ok", okPayload());
    render(<COTPane code="COT" />);
    fireEvent.click(screen.getByRole("button", { name: "TFF" }));
    expect(seen.report?.params).toMatchObject({ report_type: "tff" });
  });

  it("the search call is disabled until two characters are entered and then sends the query", () => {
    setReport("ok", okPayload());
    render(<COTPane code="COT" />);
    expect(seen.search?.enabled).toBe(false);
    const input = screen.getByLabelText("Market");
    fireEvent.change(input, { target: { value: "gold" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    expect(seen.search?.params).toEqual({ query: "gold" });
    expect(seen.search?.enabled).toBe(true);
  });

  it("picking a search match sets the market for the report", () => {
    setReport("ok", okPayload());
    setSearch("ok", {
      status: "ok",
      mode: "search",
      search: [
        {
          code: "13874A",
          market: "E-MINI S&P 500 - CHICAGO MERCANTILE EXCHANGE",
          commodity: "STOCK INDICES",
        },
      ],
    });
    render(<COTPane code="COT" />);
    const input = screen.getByLabelText("Market");
    fireEvent.change(input, { target: { value: "s&p" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    fireEvent.click(screen.getByRole("button", { name: /E-MINI S&P 500/ }));
    expect(seen.report?.params).toMatchObject({ market: "13874A" });
  });
});

describe("COT pane — views", () => {
  it("the Sentiment tab shows bias, percentile and sample size per trader group", () => {
    setReport("ok", okPayload());
    render(<COTPane code="COT" />);
    fireEvent.click(screen.getByRole("tab", { name: "Sentiment" }));
    expect(screen.getByText("Commercial net")).toBeTruthy();
    expect(screen.getByText("Speculative net")).toBeTruthy();
    expect(
      screen.getByText(/net long, crowded long end · trend bullish · pctl 90\.0 \(156 wks\)/),
    ).toBeTruthy();
    expect(screen.getByText(/contrarian neutral · pctl 62\.5/)).toBeTruthy();
  });

  it("the Sentiment tab explains a short history instead of a percentile", () => {
    setReport(
      "ok",
      okPayload({
        sentiment: {
          ...(okPayload().sentiment as Record<string, unknown>),
          note: "Only 2 weeks of history; a percentile needs at least 52.",
        },
      }),
    );
    render(<COTPane code="COT" />);
    fireEvent.click(screen.getByRole("tab", { name: "Sentiment" }));
    expect(screen.getByText(/Only 2 weeks of history/)).toBeTruthy();
  });

  it("the History tab mounts the net-position and open-interest chart", () => {
    setReport("ok", okPayload());
    render(<COTPane code="COT" />);
    fireEvent.click(screen.getByRole("tab", { name: "History" }));
    expect(screen.getByText("Net positions and open interest")).toBeTruthy();
  });

  it("export is wired to the weekly table", () => {
    setReport("ok", okPayload());
    render(<COTPane code="COT" />);
    const button = screen.getByRole("button", { name: "Export CSV" });
    expect((button as HTMLButtonElement).disabled).toBe(false);
  });
});
