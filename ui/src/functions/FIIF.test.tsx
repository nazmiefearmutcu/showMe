/**
 * FIIF pane — state, honesty and control tests.
 *
 * `useFunction` is mocked so each test sets the call state and payload. Payloads
 * follow the backend contract in fiif.py. Pins:
 *  - a missing leg renders as an em dash, never as zero;
 *  - provider down, not-yet-published and invalid input each render a named state;
 *  - the stale banner names the sessions it shows;
 *  - the lookback is sent as a param and the panel has no manual refresh control;
 *  - the table is newest first and Export CSV is wired to the stored sessions;
 *  - the rolling sums say how many sessions are still being collected.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { FIIFPane } from "./FIIF";

interface CallState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown; sources?: string[]; warnings?: string[] } | undefined;
  error?: Error | null;
}

const call: CallState = { state: "idle", data: undefined };
const seen: { params?: Record<string, unknown>; enabled?: boolean } = {};

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params?: Record<string, unknown>; enabled?: boolean }) => {
    seen.params = args.params;
    seen.enabled = args.enabled;
    return {
      state: call.state,
      data: call.data,
      error: call.error ?? null,
      refetch: vi.fn(),
    };
  },
}));

const ROW_1 = {
  date: "2026-11-26",
  fii_buy: 14000,
  fii_sell: 12000,
  fii_net: 2000,
  dii_buy: 15000,
  dii_sell: 16500,
  dii_net: -1500,
  combined_net: 500,
  fii_cum: 2000,
  dii_cum: -1500,
};

const ROW_2 = {
  date: "2026-11-27",
  fii_buy: 14259.45,
  fii_sell: 12625.12,
  fii_net: 1634.33,
  dii_buy: 17263.65,
  dii_sell: 17820.07,
  dii_net: -556.42,
  combined_net: 1077.91,
  fii_cum: 3634.33,
  dii_cum: -2056.42,
};

const ROW_GAP = {
  date: "2026-11-28",
  fii_buy: 9000,
  fii_sell: null,
  fii_net: null,
  dii_buy: 8000,
  dii_sell: 7000,
  dii_net: 1000,
  combined_net: null,
  fii_cum: null,
  dii_cum: -1056.42,
};

function okPayload(overrides: Record<string, unknown> = {}) {
  return {
    status: "ok",
    reason: null,
    unit: "INR crore",
    lookback: "60D",
    source: "NSE India FII/FPI and DII trading activity (api/fiidiiTradeReact)",
    as_of: "2026-11-27",
    latest: ROW_2,
    history: [ROW_1, ROW_2],
    history_sessions: 2,
    collecting_since: "2026-11-26",
    rolling: {
      sessions_collected: 2,
      windows: [5, 20],
      fii_net_5d: null,
      fii_net_20d: null,
      dii_net_5d: null,
      dii_net_20d: null,
    },
    cache_state: "fresh",
    fetched_at: "2026-11-27T18:00:00+00:00",
    next_actions: [],
    ...overrides,
  };
}

function setCall(
  state: CallState["state"],
  payload?: Record<string, unknown>,
  error?: Error,
) {
  call.state = state;
  call.data = payload === undefined ? undefined : { data: payload, sources: [] };
  call.error = error ?? null;
}

function renderPane() {
  return render(<FIIFPane code="FIIF" />);
}

beforeEach(() => {
  setCall("ok", okPayload());
});

afterEach(() => {
  cleanup();
});

describe("FIIF pane", () => {
  it("sends the lookback as the only param and renders no manual refresh control", () => {
    renderPane();
    expect(seen.params).toEqual({ lookback: "60D" });
    expect(seen.enabled).not.toBe(false);
    expect(screen.queryByRole("button", { name: /refresh/i })).toBeNull();
  });

  it("names the source and the as-of date in the header", () => {
    renderPane();
    expect(
      screen.getByText(/India FII\/FPI and DII · INR crore · as of 2026-11-27/),
    ).toBeTruthy();
    // The source is named in the footer and on the chart.
    expect(
      screen.getAllByText(/NSE India FII\/FPI and DII trading activity/).length,
    ).toBeGreaterThan(0);
  });

  it("shows the latest FII net and renders a missing DII net as an em dash, not zero", () => {
    setCall("ok", okPayload({ latest: { ...ROW_2, dii_net: null } }));
    renderPane();
    expect(screen.getByText("+1,634.33")).toBeTruthy();
    const diiCard = screen.getByText("DII net · latest").closest("div")?.parentElement;
    expect(diiCard?.textContent).toContain("—");
    expect(diiCard?.textContent).not.toMatch(/\b0\.00\b/);
  });

  it("states the collection start and the rolling sums still being collected", () => {
    renderPane();
    expect(screen.getByText("since 2026-11-26")).toBeTruthy();
    fireEvent.click(screen.getByRole("tab", { name: "Rolling" }));
    expect(screen.getAllByText(/collecting · 2\/5 sessions/).length).toBeGreaterThan(0);
    expect(
      screen.getByText(/Sums cover the sessions this app has stored since 2026-11-26/),
    ).toBeTruthy();
  });

  it("the table is newest first and Export CSV is enabled when sessions exist", () => {
    renderPane();
    fireEvent.click(screen.getByRole("tab", { name: "Table" }));
    const grid = screen.getByRole("table", { name: "Institutional flows by session" });
    const bodyRows = Array.from(grid.querySelectorAll("tbody tr")).map(
      (tr) => tr.textContent ?? "",
    );
    expect(bodyRows[0]).toContain("2026-11-27");
    expect(bodyRows[1]).toContain("2026-11-26");
    const button = screen.getByRole("button", { name: "Export CSV" }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
  });

  it("the table renders a gap leg as an em dash", () => {
    setCall(
      "ok",
      okPayload({ history: [ROW_1, ROW_GAP], latest: ROW_GAP, as_of: "2026-11-28" }),
    );
    renderPane();
    fireEvent.click(screen.getByRole("tab", { name: "Table" }));
    const grid = screen.getByRole("table", { name: "Institutional flows by session" });
    const gapRow = Array.from(grid.querySelectorAll("tbody tr")).find((tr) =>
      (tr.textContent ?? "").includes("2026-11-28"),
    );
    expect(gapRow?.textContent).toContain("—");
  });

  it("an unreachable NSE feed renders a named unavailable state and no chart", () => {
    setCall("ok", {
      status: "provider_unavailable",
      reason: "The NSE FII/DII feed did not answer and no session is stored yet.",
      history: [],
      latest: null,
      rolling: {
        sessions_collected: 0,
        windows: [5, 20],
        fii_net_5d: null,
        fii_net_20d: null,
        dii_net_5d: null,
        dii_net_20d: null,
      },
    });
    renderPane();
    expect(screen.getByText("NSE flows unavailable")).toBeTruthy();
    expect(screen.getByText(/did not answer and no session is stored yet/)).toBeTruthy();
    expect(screen.queryByRole("tab", { name: "Flows" })).toBeNull();
  });

  it("an unpublished session says so and keeps the stored sessions visible", () => {
    setCall(
      "ok",
      okPayload({
        status: "not_published",
        reason:
          "NSE has not published the FII/DII report for the latest session yet (usually after the evening release).",
      }),
    );
    renderPane();
    expect(screen.getByRole("status").textContent).toContain("has not published");
    expect(screen.getByRole("tab", { name: "Table" })).toBeTruthy();
  });

  it("an empty store with no publication shows a named empty state", () => {
    setCall(
      "ok",
      okPayload({
        status: "not_published",
        history: [],
        latest: null,
        history_sessions: 0,
        collecting_since: null,
        reason: "NSE publishes the FII/DII report each evening.",
      }),
    );
    renderPane();
    expect(screen.getByText("Not yet published")).toBeTruthy();
  });

  it("a stale cached session shows a banner that names the last stored session", () => {
    setCall("ok", okPayload({ cache_state: "stale" }));
    renderPane();
    expect(screen.getByRole("status").textContent).toContain(
      "Showing stored sessions up to 2026-11-27",
    );
  });

  it("an invalid lookback renders the input-error state", () => {
    setCall("ok", {
      status: "input_error",
      reason: "Lookback must be one of 20D, 60D, 1Y, MAX.",
    });
    renderPane();
    expect(screen.getByText("Check the selection")).toBeTruthy();
  });

  it("a failed request with no data renders the error state", () => {
    setCall("error", undefined, new Error("sidecar down"));
    renderPane();
    expect(screen.getByText("Could not load institutional flows")).toBeTruthy();
    expect(screen.getByText("sidecar down")).toBeTruthy();
  });

  it("switching the history option sends the new lookback", () => {
    renderPane();
    fireEvent.click(screen.getByRole("button", { name: "1Y" }));
    expect(seen.params).toEqual({ lookback: "1Y" });
  });
});

describe("FIIF pane index overlay", () => {
  it("aligns the NIFTY 50 return with the flows on the right axis and keeps cumulative crore on its own chart", () => {
    setCall(
      "ok",
      okPayload({
        history: [
          { ...ROW_1, index_return_pct: 0.5 },
          { ...ROW_2, index_return_pct: null },
        ],
        index: {
          symbol: "^NSEI",
          status: "ok",
          source: "Yahoo Finance daily close (^NSEI)",
          reason: null,
          as_of: "2026-11-27",
        },
      }),
    );
    renderPane();
    // The index return is a line on the flow chart's own right (percent) axis, not a separate chart.
    expect(screen.getByTestId("fiif-net-chart")).toBeTruthy();
    expect(screen.queryByTestId("fiif-index-chart")).toBeNull();
    expect(screen.getByTestId("fiif-cumulative-chart")).toBeTruthy();
    expect(screen.queryByText(/Right axis is shared/)).toBeNull();
    expect(screen.getAllByText(/right axis/).length).toBeGreaterThan(0);
  });

  it("says why the overlay is empty when the index fetched but no session has a return yet", () => {
    setCall(
      "ok",
      okPayload({
        history: [
          { ...ROW_1, index_return_pct: null },
          { ...ROW_2, index_return_pct: null },
        ],
        index: {
          symbol: "^NSEI",
          status: "ok",
          reason: "No stored session has both its own and the prior NIFTY 50 close yet.",
          as_of: "2026-11-27",
        },
      }),
    );
    renderPane();
    expect(screen.queryByTestId("fiif-index-chart")).toBeNull();
    expect(
      screen.getByText(/NIFTY 50 overlay: No stored session has both its own and the prior NIFTY 50 close yet/),
    ).toBeTruthy();
  });

  it("names why the overlay is empty instead of drawing zeros", () => {
    setCall(
      "ok",
      okPayload({
        index: {
          symbol: "^NSEI",
          status: "unavailable",
          reason: "NIFTY 50 prices could not be fetched (TimeoutError); the overlay is empty.",
          as_of: null,
        },
      }),
    );
    renderPane();
    expect(screen.queryByTestId("fiif-index-chart")).toBeNull();
    expect(screen.getByText(/NIFTY 50 overlay: NIFTY 50 prices could not be fetched/)).toBeTruthy();
  });
});
