/**
 * SCAN rule panel: request building, run / stop, the match table with its
 * provenance and failures, and "Save as watch" (watchlist + a backend scan watch).
 */
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/scanner-rules", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/scanner-rules")>();
  return {
    ...actual,
    runScanRules: vi.fn(),
    fetchScanWatches: vi.fn(async () => WATCH_LIST_EMPTY),
    createScanWatch: vi.fn(async () => ({ id: "scanw-1" })),
    setScanWatchEnabled: vi.fn(async () => ({})),
    deleteScanWatch: vi.fn(async () => undefined),
  };
});
vi.mock("@/lib/watchlist", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/watchlist")>();
  return { ...actual, addSymbol: vi.fn(async () => []), isWatched: vi.fn(() => false) };
});
vi.mock("@/lib/tauri", () => ({
  invoke: vi.fn(async () => undefined),
  isInTauri: vi.fn(() => false),
}));

import { ScanRulePanel, buildScanRulesRequest } from "./SCAN.rules";
import {
  createScanWatch,
  fetchScanWatches,
  runScanRules,
  type ScanRulesResult,
  type ScanWatch,
  type ScanWatchList,
} from "@/lib/scanner-rules";
import { addSymbol, isWatched } from "@/lib/watchlist";

const WATCH_LIST_EMPTY: ScanWatchList = {
  rows: [],
  count: 0,
  evaluator_running: false,
  evaluator_last_tick_at: null,
  limits: { min_interval_minutes: 5, max_interval_minutes: 1440, max_watches: 20, max_symbols: 40 },
};

function watchRow(over: Partial<ScanWatch> = {}): ScanWatch {
  return {
    id: "scanw-1",
    name: "Rising AAPL",
    universe: "EQUITY:US:LARGE",
    symbols: [],
    interval: "1d",
    indicators: [{ alias: "fast", id: "sma", params: { period: 2 } }],
    rules: [{ kind: "greater_than", left: "fast", right: "literal:20" }],
    logic: "all",
    interval_minutes: 60,
    enabled: true,
    created_at: "2026-11-30T00:00:00+00:00",
    last_run_at: null,
    next_run_at: null,
    last_error: null,
    last_error_at: null,
    last_status: null,
    last_as_of: null,
    last_failures: 0,
    matched: ["AAPL"],
    armed: true,
    ...over,
  };
}

const mockedRun = vi.mocked(runScanRules);
const mockedCreate = vi.mocked(createScanWatch);
const mockedFetchWatches = vi.mocked(fetchScanWatches);
const mockedAdd = vi.mocked(addSymbol);
const mockedWatched = vi.mocked(isWatched);

const UNIVERSES = [{ key: "EQUITY:US:LARGE", asset_class: "EQUITY", size: 20 }];

function result(extra: Partial<ScanRulesResult> = {}): ScanRulesResult {
  return {
    status: "partial",
    universe: "EQUITY:US:LARGE",
    interval: "1d",
    logic: "all",
    rules: ["rsi14 crosses below 30"],
    requested: 3,
    scanned: 2,
    matched: 2,
    matches: [
      {
        symbol: "AAPL",
        matched_rules: ["rsi14 crosses below 30"],
        values: { rsi14: 28.4, close: 190.5 },
        as_of: "2026-11-27T00:00:00+00:00",
        source: "yahoo",
        interval: "1d",
        last_fetched_at: "2026-11-30T00:00:00+00:00",
      },
      {
        symbol: "MSFT",
        matched_rules: ["rsi14 crosses below 30"],
        values: { rsi14: null, close: 410 },
        as_of: "2026-11-27T00:00:00+00:00",
        source: "yahoo",
        interval: "1d",
        last_fetched_at: "2026-11-30T00:00:00+00:00",
      },
    ],
    failures: [{ symbol: "BOOM", reason: "yahoo fetch failed" }],
    sources: ["yahoo"],
    as_of: "2026-11-30T00:00:00+00:00",
    source_note: "Values are from the last complete bar of each symbol.",
    ...extra,
  };
}

beforeEach(() => {
  localStorage.clear();
  mockedFetchWatches.mockReset();
  mockedFetchWatches.mockResolvedValue(WATCH_LIST_EMPTY);
  mockedCreate.mockReset();
  mockedCreate.mockResolvedValue(watchRow());
  mockedRun.mockReset();
  mockedAdd.mockReset();
  mockedAdd.mockResolvedValue([]);
  mockedWatched.mockReset();
  mockedWatched.mockReturnValue(false);
});

describe("buildScanRulesRequest", () => {
  const base = {
    universe: "EQUITY:US:LARGE",
    customSymbols: "",
    interval: "1d",
    indicators: [{ alias: "rsi14", id: "rsi", period: "14" }],
    rules: [{ kind: "crosses_below" as const, left: "rsi14", right: "literal:30" }],
    logic: "all" as const,
  };

  it("sends the universe when no symbols are listed", () => {
    const out = buildScanRulesRequest(base);
    expect(out).toEqual({
      ok: true,
      body: {
        interval: "1d",
        indicators: [{ alias: "rsi14", id: "rsi", params: { period: 14 } }],
        rules: base.rules,
        logic: "all",
        universe: "EQUITY:US:LARGE",
      },
    });
  });

  it("uses listed symbols instead of the universe, de-duplicated and upper-cased", () => {
    const out = buildScanRulesRequest({
      ...base,
      customSymbols: "aapl, msft aapl;btcusdt",
    });
    expect(out.ok).toBe(true);
    if (out.ok) {
      expect(out.body.symbols).toEqual(["AAPL", "MSFT", "BTCUSDT"]);
      expect(out.body.universe).toBeUndefined();
    }
  });

  it("refuses an operand that is not an indicator or price field", () => {
    const out = buildScanRulesRequest({
      ...base,
      rules: [{ kind: "greater_than", left: "nope", right: "literal:1" }],
    });
    expect(out).toEqual({ ok: false, reason: 'Rule left side "nope" is not defined.' });
  });

  it("refuses duplicate indicator names", () => {
    const out = buildScanRulesRequest({
      ...base,
      indicators: [
        { alias: "x", id: "rsi", period: "14" },
        { alias: "x", id: "ema", period: "20" },
      ],
    });
    expect(out.ok).toBe(false);
  });

  it("drops the period for indicators that take none (macd)", () => {
    const out = buildScanRulesRequest({
      ...base,
      indicators: [{ alias: "m", id: "macd", period: "12" }],
      rules: [{ kind: "greater_than", left: "m", right: "literal:0" }],
    });
    expect(out.ok && out.body.indicators[0].params).toEqual({});
  });

  it("caps the symbol list at 40", () => {
    const many = Array.from({ length: 41 }, (_, i) => `S${i}`).join(",");
    const out = buildScanRulesRequest({ ...base, customSymbols: many });
    expect(out.ok).toBe(false);
  });
});

describe("ScanRulePanel", () => {
  it("builds rules with the STRA condition builder and runs over the universe", async () => {
    mockedRun.mockResolvedValue(result());
    render(<ScanRulePanel universes={UNIVERSES} />);
    expect(screen.getByLabelText("rule-0-left")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Run rule scan" }));
    await waitFor(() => expect(mockedRun).toHaveBeenCalledTimes(1));
    const [body] = mockedRun.mock.calls[0];
    expect(body.universe).toBe("EQUITY:US:LARGE");
    expect(body.rules[0]).toMatchObject({
      kind: "crosses_below",
      left: "rsi14",
      right: "literal:30",
    });
  });

  it("shows matched rule text, indicator values and provenance, and names failed symbols", async () => {
    mockedRun.mockResolvedValue(result());
    render(<ScanRulePanel universes={UNIVERSES} />);
    fireEvent.click(screen.getByRole("button", { name: "Run rule scan" }));
    await waitFor(() => expect(screen.getByText("AAPL")).toBeTruthy());
    expect(screen.getAllByText("rsi14 crosses below 30").length).toBeGreaterThan(0);
    expect(screen.getByText("28.40")).toBeTruthy();
    // A null indicator value is shown as a gap, never as zero.
    expect(screen.queryByText("0.00")).toBeNull();
    const provenance = screen.getByTestId("scan-rules-provenance").textContent ?? "";
    expect(provenance).toContain("Source: yahoo");
    expect(provenance).toContain("2026-11-30 00:00 UTC");
    expect(screen.getByText("1 symbol could not be loaded")).toBeTruthy();
  });

  it("says when nothing matched, without implying the failed symbols were checked", async () => {
    mockedRun.mockResolvedValue(result({ matches: [], matched: 0, status: "partial" }));
    render(<ScanRulePanel universes={UNIVERSES} />);
    fireEvent.click(screen.getByRole("button", { name: "Run rule scan" }));
    await waitFor(() =>
      expect(screen.getByText("No symbol matched these conditions")).toBeTruthy(),
    );
  });

  it("says how many symbols a budgeted universe run did not reach, never as no match", async () => {
    mockedRun.mockResolvedValue(
      result({ matches: [], matched: 0, requested: 130, scanned: 60, unreached: ["R60", "R61"] }),
    );
    render(<ScanRulePanel universes={UNIVERSES} />);
    fireEvent.click(screen.getByRole("button", { name: "Run rule scan" }));
    await waitFor(() =>
      expect(screen.getByText(/2 of 130 symbols were not reached/)).toBeTruthy(),
    );
    expect(screen.getByText(/They are not counted as no match/)).toBeTruthy();
  });

  it("shows no unreached note when every symbol was reached", async () => {
    mockedRun.mockResolvedValue(result({ unreached: [] }));
    render(<ScanRulePanel universes={UNIVERSES} />);
    fireEvent.click(screen.getByRole("button", { name: "Run rule scan" }));
    await waitFor(() => expect(screen.getByText("AAPL")).toBeTruthy());
    expect(screen.queryByText(/were not reached/)).toBeNull();
  });

  it("aborts the request when Stop is pressed", async () => {
    let captured: AbortSignal | undefined;
    mockedRun.mockImplementation(
      (_body, signal) =>
        new Promise((_resolve, reject) => {
          captured = signal;
          signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError")),
          );
        }),
    );
    render(<ScanRulePanel universes={UNIVERSES} />);
    fireEvent.click(screen.getByRole("button", { name: "Run rule scan" }));
    const stop = await screen.findByRole("button", { name: "Stop rule scan" });
    fireEvent.click(stop);
    expect(captured?.aborted).toBe(true);
    await waitFor(() => expect(screen.getByText(/Scan stopped/)).toBeTruthy());
  });

  it("writes matched symbols to the watchlist and saves a backend scan watch", async () => {
    mockedRun.mockResolvedValue(result());
    mockedWatched.mockImplementation((sym) => sym === "MSFT");
    mockedFetchWatches.mockResolvedValue({
      ...WATCH_LIST_EMPTY,
      rows: [watchRow()],
      count: 1,
      evaluator_running: true,
    });
    render(<ScanRulePanel universes={UNIVERSES} />);
    fireEvent.click(screen.getByRole("button", { name: "Run rule scan" }));
    await waitFor(() => expect(screen.getByText("AAPL")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Save as watch" }));
    await waitFor(() => expect(mockedAdd).toHaveBeenCalledTimes(1));
    expect(mockedAdd).toHaveBeenCalledWith("AAPL");
    expect(await screen.findByText(/1 added, 1 already watched/)).toBeTruthy();

    expect(mockedCreate).toHaveBeenCalledTimes(1);
    expect(mockedCreate.mock.calls[0][0]).toMatchObject({
      universe: "EQUITY:US:LARGE",
      interval: "1d",
      logic: "all",
      interval_minutes: 60,
    });
    expect(await screen.findByText(/Saved as a background watch/)).toBeTruthy();
    expect(await screen.findByText(/EQUITY:US:LARGE · 1 rule · all/)).toBeTruthy();
    expect(screen.getByText(/re-runs each watch on its own interval/)).toBeTruthy();
  });

  it("says so when the watch could not be saved and keeps the watchlist result", async () => {
    mockedRun.mockResolvedValue(result());
    mockedCreate.mockRejectedValueOnce(new Error("at most 20 scan watches can be stored"));
    render(<ScanRulePanel universes={UNIVERSES} />);
    fireEvent.click(screen.getByRole("button", { name: "Run rule scan" }));
    await waitFor(() => expect(screen.getByText("AAPL")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Save as watch" }));
    expect(await screen.findByText(/Watch not saved: at most 20 scan watches/)).toBeTruthy();
  });

  it("shows baseline coverage and a resuming pass for a roster watch that is not complete yet", async () => {
    mockedFetchWatches.mockResolvedValue({
      ...WATCH_LIST_EMPTY,
      rows: [
        watchRow({
          symbols: ["A", "B", "C", "D"],
          baseline_done: false,
          covered: ["A", "B"],
          last_coverage: { requested: 4, reached: 2, scanned: 2, baseline_done: false },
        }),
      ],
      count: 1,
    });
    render(<ScanRulePanel universes={UNIVERSES} />);
    expect(await screen.findByText(/baseline 2 of 4 symbols \(no alerts until complete\)/)).toBeTruthy();
    expect(screen.getByText(/last pass reached 2 of 4; resumes next pass/)).toBeTruthy();
  });

  it("states that the background evaluator is off when no watch can run", async () => {
    mockedFetchWatches.mockResolvedValue({ ...WATCH_LIST_EMPTY, rows: [watchRow()], count: 1 });
    render(<ScanRulePanel universes={UNIVERSES} />);
    expect(await screen.findByText(/background evaluator is not running/)).toBeTruthy();
  });

  it("disables Save as watch when nothing matched", async () => {
    mockedRun.mockResolvedValue(result({ matches: [], matched: 0 }));
    render(<ScanRulePanel universes={UNIVERSES} />);
    fireEvent.click(screen.getByRole("button", { name: "Run rule scan" }));
    await waitFor(() =>
      expect(screen.getByText("No symbol matched these conditions")).toBeTruthy(),
    );
    expect(
      (screen.queryByRole("button", { name: "Save as watch" }) as HTMLButtonElement | null)
        ?.disabled ?? true,
    ).toBe(true);
  });
});
