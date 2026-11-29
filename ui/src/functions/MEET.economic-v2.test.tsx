/**
 * MEET calendar mode — economic rows carry the Awareness v2 release keys under
 * `details` (lane uical). Only the economic-row rendering is pinned here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MEETPane } from "./MEET";

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown; sources?: string[]; elapsed_ms?: number } | undefined;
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

vi.mock("@/lib/useVisibilityTick", () => ({
  useVisibilityTick: () => 0,
}));

vi.mock("@/lib/market-data", () => ({
  useLiveQuote: () => ({ price: 100, changePct: 1.5, loading: false, stale: false }),
}));

const HOUR = 3_600_000;

function econRow(id: string, title: string, details: Record<string, unknown>) {
  return {
    id: `economic:${id}`,
    kind: "economic",
    title,
    countries: ["US"],
    country_names: ["United States"],
    when_utc: new Date(Date.now() + 30 * HOUR).toISOString(),
    seconds_to_event: 30 * 3600,
    impact: "high",
    pairs: [],
    source: "forex_factory",
    spot: false,
    pinned: false,
    currencies: ["USD"],
    details: { forecast: "1.0%", previous: "0.9%", unit: "%", ...details },
  };
}

function setCalendar(rows: unknown[], extra: Record<string, unknown> = {}) {
  mockFn.state = "ok";
  mockFn.data = {
    data: { status: "ok", rows, meta: { providers: [] }, ...extra },
    sources: ["forex_factory"],
    elapsed_ms: 5,
  };
}

beforeEach(() => {
  window.localStorage.clear();
  window.localStorage.setItem("showme.meet.mode", "calendar");
});

afterEach(() => {
  cleanup();
  mockFn.state = "idle";
  mockFn.data = undefined;
});

describe("MEET calendar economic rows (Awareness v2 release state)", () => {
  it("shows the release-state pill from details.actual_state and the honest actual label", () => {
    setCalendar([
      econRow("unemp", "Unemployment Rate", { actual_state: "unavailable", actual: null, actual_note: "source returned no print" }),
      econRow("claims", "Jobless Claims", { actual_state: "awaiting", actual: null }),
      econRow("durable", "Durable Goods", { actual_state: "past_no_actual", actual: null }),
    ]);
    const { container } = render(<MEETPane code="MEET" />);
    const pills = Array.from(container.querySelectorAll<HTMLElement>(".aw-state")).map((el) => el.textContent);
    expect(pills).toContain("actual unavailable");
    expect(pills).toContain("awaiting");
    expect(pills).toContain("no actual yet");
    // The Actual cell says the same thing for the unavailable and past rows.
    expect(screen.getAllByText("actual unavailable").length).toBeGreaterThanOrEqual(2);
    const unavailable = container.querySelector<HTMLElement>(".aw-state[data-state='unavailable']");
    expect(unavailable?.getAttribute("title")).toBe("source returned no print");
  });

  it("adds a frozen-source pill with stale_note as its title", () => {
    const note = "frozen: last copy from econ.forexfactory is 9 days old";
    setCalendar([
      econRow("stale", "Old Print", { actual_state: "past_no_actual", actual: null, stale: true, stale_note: note }),
    ]);
    const { container } = render(<MEETPane code="MEET" />);
    const frozen = container.querySelector<HTMLElement>(".aw-state--frozen");
    expect(frozen?.textContent).toBe("frozen source");
    expect(frozen?.getAttribute("title")).toBe(note);
  });

  it("passes dataset_freshness to the health strip so a stale dataset warns", () => {
    setCalendar([econRow("claims", "Jobless Claims", { actual_state: "awaiting", actual: null })], {
      dataset_freshness: [
        { dataset: "econ", status: "stale", reason: "no provider update", newest_at: new Date(Date.now() - 5 * HOUR).toISOString(), source: "awareness:/status", live: true },
      ],
    });
    render(<MEETPane code="MEET" />);
    expect(screen.getByText(/econ data stale/)).toBeTruthy();
  });

  it("shows only the cancelled marker from details.status when actual_state is awaiting", () => {
    setCalendar([
      econRow("cancel", "Cancelled Print", { status: "cancelled", actual_state: "awaiting", actual: null }),
    ]);
    const { container } = render(<MEETPane code="MEET" />);
    const cancelled = container.querySelectorAll<HTMLElement>(".aw-state[data-state='cancelled']");
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]?.textContent).toBe("cancelled");
    expect(container.querySelector(".aw-state[data-state='awaiting']")).toBeNull();
    expect(container.querySelectorAll(".aw-state")).toHaveLength(1);
    // The only economic row in this fixture: no awaiting or pending text anywhere in the table body.
    expect(container.textContent).toContain("Cancelled Print");
    expect(container.textContent).not.toMatch(/awaiting|pending/i);
  });

  it("marks a cancelled economic row without actual_state as cancelled once", () => {
    setCalendar([econRow("cancel2", "Cancelled Print", { status: "cancelled" })]);
    const { container } = render(<MEETPane code="MEET" />);
    const pills = Array.from(container.querySelectorAll<HTMLElement>(".aw-state")).filter(
      (el) => el.textContent === "cancelled",
    );
    expect(pills).toHaveLength(1);
  });

  it("renders no release pill for an economic row without the v2 keys", () => {
    setCalendar([econRow("legacy", "Legacy Print", { actual: "2.0%" })]);
    const { container } = render(<MEETPane code="MEET" />);
    expect(container.querySelector(".aw-state")).toBeNull();
    expect(container.textContent).toContain("2.0%");
  });
});
