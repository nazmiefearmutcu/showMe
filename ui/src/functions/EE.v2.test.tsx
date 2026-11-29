/**
 * EE pane — Awareness v2 fields (lane uical): history date_status and time labels,
 * the derived-from-filing marker, value_sources, the SEC link, the next report
 * date status and the dataset freshness strip. Rows trimmed from ui-samples/EE.json.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { EEPane } from "./EE";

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

const ROWS = [
  {
    symbol: "AAPL",
    period: "2026Q4",
    date: "2026-11-02",
    reported_at: "2026-11-02T21:30:23+00:00",
    time_of_day: "amc",
    status: "reported",
    date_status: "reported",
    actual: 2.11,
    estimate: 1.98,
    surprisePercent: 6.57,
    eps_actual_derived: true,
    sec_url: "https://www.sec.gov/Archives/edgar/data/320193/000032019326000024/aapl-20261102.htm",
    sources: ["sec", "nasdaq"],
    value_sources: {
      eps_actual: "awareness_derived_from_filing",
      eps_estimate: "awareness:earnings_history",
      eps_surprise_pct: "awareness:earnings_history",
    },
    source_mode: "awareness_earnings_history",
  },
  {
    symbol: "AAPL",
    period: "2026Q3",
    date: "2026-07-30",
    time_of_day: "bmo",
    status: "reported",
    date_status: "confirmed",
    actual: 2.02,
    estimate: 1.89,
    surprisePercent: 6.88,
    eps_actual_derived: false,
    sec_url: null,
    value_sources: { eps_actual: "awareness:earnings_history", eps_estimate: "yfinance" },
    source_mode: "awareness_earnings_history",
  },
];

function setOk(extra: Record<string, unknown> = {}) {
  mockFn.state = "ok";
  mockFn.data = {
    data: {
      status: "ok",
      symbol: "AAPL",
      rows: ROWS,
      next_report: null,
      meta: { providers: [] },
      ...extra,
    },
    sources: ["awareness:corporate", "awareness:earnings_history"],
    elapsed_ms: 6,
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

describe("EE history rows (Awareness v2)", () => {
  it("labels each row's date_status and time_of_day", () => {
    setOk();
    const { container } = render(<EEPane code="EE" symbol="AAPL" />);
    const statuses = Array.from(container.querySelectorAll<HTMLElement>("[data-date-status]")).map(
      (el) => el.textContent,
    );
    expect(statuses).toEqual(["reported", "confirmed"]);
    expect(screen.getByText("after close")).toBeTruthy();
    expect(screen.getByText("before open")).toBeTruthy();
  });

  it("marks an EPS actual derived from the filing only where the payload says so", () => {
    setOk();
    render(<EEPane code="EE" symbol="AAPL" />);
    const markers = screen.getAllByText("derived from filing");
    expect(markers).toHaveLength(1);
    expect(markers[0].getAttribute("title")).toBe("EPS actual derived from the filing");
  });

  it("names the provider that filled a consensus estimate", () => {
    setOk();
    render(<EEPane code="EE" symbol="AAPL" />);
    expect(screen.getByText("estimate: awareness:earnings_history")).toBeTruthy();
    expect(screen.getByText("estimate: yfinance")).toBeTruthy();
  });

  it("links the SEC filing only for an http(s) sec_url", () => {
    setOk();
    render(<EEPane code="EE" symbol="AAPL" />);
    const sec = screen.getByRole("link", { name: "SEC" });
    expect(sec.getAttribute("href")).toBe(ROWS[0].sec_url);
    expect(sec.getAttribute("rel")).toBe("noopener noreferrer");
    expect(screen.getAllByRole("link", { name: "SEC" })).toHaveLength(1);
  });
});

describe("EE next report and freshness", () => {
  it("shows the next report date with its date_status label in the footer", () => {
    setOk({ next_report: { date: "2026-12-01", estimate: null, status: "scheduled", date_status: "unstated" } });
    const { container } = render(<EEPane code="EE" symbol="AAPL" />);
    expect(container.textContent).toContain("2026-12-01 · date not confirmed");
  });

  it("passes dataset_freshness to the health strip so a stale dataset warns", () => {
    setOk({
      dataset_freshness: [
        { dataset: "corp", status: "stale", reason: "no provider update", newest_at: "2026-11-01T00:00:00Z", source: "awareness:/status", live: true },
      ],
    });
    render(<EEPane code="EE" symbol="AAPL" />);
    expect(screen.getByText(/corp data stale/)).toBeTruthy();
  });
});
