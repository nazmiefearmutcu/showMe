/**
 * ERN pane — Awareness v2 fields (lane uical): date_status labels, time_of_day labels,
 * EPS estimate/actual, KAP deadline windows, source meta, SEC link, frozen source and
 * the dataset freshness strip. Rows are trimmed from ui-samples/ERN.json.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { ERNPane } from "./ERN";

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: Record<string, unknown> | undefined;
  error?: Error | null;
}

const mockFn: MockFnState = { state: "idle", data: undefined, error: null };

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mockFn.state,
    data: mockFn.data,
    error: mockFn.error,
    refetch: vi.fn(),
  }),
}));

const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

function ernRow(overrides: Record<string, unknown>) {
  return {
    date: day(1),
    time_of_day: "unknown",
    symbol: "TST",
    company: "Test Co",
    eps_estimate: null,
    eps_estimate_low: null,
    eps_estimate_high: null,
    num_estimates: null,
    fiscal_quarter: "Sep/2026",
    market_cap: null,
    last_year_eps: null,
    last_year_report_date: null,
    status: "scheduled",
    date_kind: "report_date",
    date_status: "unstated",
    report_period: null,
    deadline_window_start: null,
    in_watchlist: false,
    sources: [],
    eps_actual: null,
    eps_surprise_pct: null,
    date_sources: null,
    date_conflict: null,
    stale: false,
    sec_url: null,
    ...overrides,
  };
}

function setOk(rows: unknown[], extra: Record<string, unknown> = {}) {
  mockFn.state = "ok";
  mockFn.data = {
    data: { status: "ok", rows, by_day: {}, meta: { providers: [] }, ...extra },
    sources: ["awareness:corporate"],
    elapsed_ms: 5,
  };
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  mockFn.state = "idle";
  mockFn.data = undefined;
});

describe("ERN date_status labels", () => {
  it("maps each date_status to its label", () => {
    setOk([
      ernRow({ symbol: "RPT", date_status: "reported" }),
      ernRow({ symbol: "CNF", date_status: "confirmed" }),
      ernRow({ symbol: "UNC", date_status: "unconfirmed" }),
      ernRow({ symbol: "UNS", date_status: "unstated" }),
      ernRow({ symbol: "CNF2", date_status: "conflict", date_sources: { zacks: "2026-11-30", nasdaq: "2026-12-01" } }),
    ]);
    const { container } = render(<ERNPane code="ERN" />);
    const labels = Array.from(container.querySelectorAll<HTMLElement>("[data-date-status]")).map(
      (el) => el.textContent,
    );
    expect(labels).toEqual(expect.arrayContaining(["reported", "confirmed", "unconfirmed", "date not confirmed", "dates conflict"]));
    const conflict = container.querySelector<HTMLElement>("[data-date-status='conflict']")!;
    expect(conflict.getAttribute("title")).toBe("zacks: 2026-11-30 · nasdaq: 2026-12-01");
  });

  it("labels a KAP deadline status as KAP deadline in its window", () => {
    setOk([
      ernRow({
        symbol: "BTCIM.IS",
        date: day(4),
        date_kind: "deadline",
        date_status: "deadline",
        status: "estimated",
        report_period: "9 Aylık",
        deadline_window_start: day(-40),
      }),
    ]);
    render(<ERNPane code="ERN" />);
    const section = screen.getByRole("rowgroup", { name: "KAP deadline windows" });
    expect(section.textContent).toContain("KAP deadline");
    expect(section.textContent).toContain(`window ${day(-40)} → ${day(4)}`);
    expect(section.textContent).toContain("9 Aylık");
  });
});

describe("ERN time_of_day labels", () => {
  it("reads bmo, amc and unknown as before open, after close and time not set", () => {
    setOk([
      ernRow({ symbol: "B1", time_of_day: "bmo" }),
      ernRow({ symbol: "A1", time_of_day: "amc" }),
      ernRow({ symbol: "U1", time_of_day: "unknown" }),
    ]);
    const { container } = render(<ERNPane code="ERN" />);
    const labels = Array.from(container.querySelectorAll(".aw-ern__timelabel")).map((el) => el.textContent);
    expect(labels).toEqual(["before open", "after close", "time not set"]);
  });

  it("renders no time label when time_of_day is absent", () => {
    setOk([ernRow({ symbol: "N1", time_of_day: null })]);
    const { container } = render(<ERNPane code="ERN" />);
    expect(container.querySelectorAll(".aw-ern__timelabel")).toHaveLength(0);
    expect(container.textContent).not.toContain("time not set");
  });
});

describe("ERN deadline rows", () => {
  it("keeps deadline rows out of day counts and lists them in the KAP section", () => {
    setOk([
      ernRow({ symbol: "REP", date: day(1), time_of_day: "bmo", date_status: "unstated" }),
      ernRow({ symbol: "DEAD", date: day(1), date_kind: "deadline", date_status: "deadline", deadline_window_start: day(-5) }),
    ]);
    const { container } = render(<ERNPane code="ERN" />);
    // The report day counts only the non-deadline row.
    expect(container.querySelector(".aw-ern__daymeta")!.textContent).toBe("1 reports");
    expect(container.textContent).toContain("1 KAP deadlines");
    const section = screen.getByRole("rowgroup", { name: "KAP deadline windows" });
    expect(section.textContent).toContain("DEAD");
  });
});

describe("ERN EPS, sources and market cap", () => {
  it("says no published estimate when eps_estimate is null and shows the range in the title", () => {
    setOk([
      ernRow({ symbol: "NOE", eps_estimate: null, num_estimates: 3 }),
      ernRow({ symbol: "RNG", eps_estimate: 1.5, eps_estimate_low: 1.4, eps_estimate_high: 1.6, num_estimates: 9 }),
    ]);
    const { container } = render(<ERNPane code="ERN" />);
    expect(screen.getByText("no published estimate")).toBeTruthy();
    const ranged = container.querySelector("[title='estimate range 1.40 to 1.60']");
    expect(ranged?.textContent).toContain("1.50");
  });

  it("shows the sources and compact market cap in the row meta", () => {
    setOk([
      ernRow({ symbol: "NVDA", market_cap: 262_000_000_000, sources: [{ provider: "zacks" }] }),
    ]);
    render(<ERNPane code="ERN" />);
    expect(screen.getByText("Zacks · $262.0B")).toBeTruthy();
  });

  it("shows the reported EPS actual with a surprise marker and the SEC link", () => {
    setOk([
      ernRow({
        symbol: "ACT",
        date_status: "reported",
        eps_estimate: 1.1,
        eps_actual: 1.21,
        eps_surprise_pct: 10,
        sec_url: "https://www.sec.gov/Archives/edgar/data/1/0001.htm",
      }),
    ]);
    render(<ERNPane code="ERN" />);
    expect(screen.getByLabelText("Above consensus by +10.00%")).toBeTruthy();
    expect(screen.getByText("act 1.21", { exact: false })).toBeTruthy();
    const sec = screen.getByRole("link", { name: "SEC" });
    expect(sec.getAttribute("href")).toBe("https://www.sec.gov/Archives/edgar/data/1/0001.htm");
    expect(sec.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("does not link a non-http SEC value", () => {
    setOk([ernRow({ symbol: "BAD", sec_url: "javascript:alert(1)" })]);
    render(<ERNPane code="ERN" />);
    expect(screen.queryByRole("link", { name: "SEC" })).toBeNull();
  });

  it("marks a stale row as a frozen source", () => {
    setOk([ernRow({ symbol: "OLD", stale: true })]);
    const { container } = render(<ERNPane code="ERN" />);
    expect(container.querySelector(".aw-state--frozen")?.textContent).toBe("frozen source");
  });
});

describe("ERN dataset freshness strip", () => {
  it("passes dataset_freshness to the health strip so a stale dataset warns", () => {
    setOk([ernRow({ symbol: "X1" })], {
      dataset_freshness: [
        { dataset: "corporate", status: "stale", reason: "no provider update", newest_at: day(0), source: "awareness:/status", live: true },
      ],
    });
    render(<ERNPane code="ERN" />);
    expect(screen.getByText(/corporate data stale/)).toBeTruthy();
  });
});
