/**
 * ECO day paging and per-cell source tooltips.
 *
 * The calendar is grouped by day, so the pager moves by whole trading days
 * (seven per page) and never splits a day. Every value cell names its source
 * and as-of in a title, so a hover says where the number came from. The CSV
 * and copy export still cover every row, which the pager does not change.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ECOPane } from "./ECO";

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: Record<string, unknown> | undefined;
  error?: Error | null;
}

const mockFn: MockFnState = { state: "idle", data: undefined, error: null };

function setMockFn(next: MockFnState) {
  mockFn.state = next.state;
  mockFn.data = next.data;
  mockFn.error = next.error ?? null;
}

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mockFn.state,
    data: mockFn.data,
    error: mockFn.error,
    refetch: vi.fn(),
  }),
}));

const DAY = 86_400_000;
const FETCHED = "2026-11-28T09:00:00.000Z";

/** Sixteen consecutive days, one scheduled event per day: three pages of seven, seven, two. */
function sixteenDayPayload() {
  const start = Date.now() + 2 * 3_600_000;
  const rows = Array.from({ length: 16 }, (_, i) => ({
    id: `evt-${i + 1}`,
    date: new Date(start + i * DAY).toISOString(),
    country: "US",
    currency: "USD",
    event: `Event ${i + 1}`,
    importance: 2,
    actual: null,
    forecast: "1.0%",
    previous: null,
    unit: "%",
    surprise: null,
    surprise_direction: null,
    status: "scheduled",
    sources: [{ provider: "econ.nasdaq", basis: "consensus", fetched_at: FETCHED }],
  }));
  return {
    status: "ok",
    rows,
    holidays: [],
    meta: {
      generated_at: FETCHED,
      providers: [{ provider: "econ.nasdaq", status: "ok", last_ok_at: FETCHED }],
    },
  };
}

function setOk(payload: Record<string, unknown>) {
  setMockFn({
    state: "ok",
    data: { data: payload, sources: ["awareness:econ"], elapsed_ms: 12 },
  });
}

beforeEach(() => {
  setMockFn({ state: "idle" });
  window.localStorage.clear();
});

afterEach(() => cleanup());

describe("ECO day pager", () => {
  it("shows seven days per page with the day range and page count", () => {
    setOk(sixteenDayPayload());
    render(<ECOPane code="ECO" />);
    expect(screen.getByText("Event 1")).toBeTruthy();
    expect(screen.queryByText("Event 8")).toBeNull();
    const pager = screen.getByRole("navigation", { name: "Calendar day pages" });
    expect(pager.textContent).toContain("Days 1–7 of 16");
    expect(pager.textContent).toContain("page 1 of 3");
  });

  it("moves forward and back by whole days and disables the ends", () => {
    setOk(sixteenDayPayload());
    render(<ECOPane code="ECO" />);
    const earlier = screen.getByRole("button", {
      name: "Earlier days",
    }) as HTMLButtonElement;
    const later = screen.getByRole("button", { name: "Later days" }) as HTMLButtonElement;
    expect(earlier.disabled).toBe(true);
    fireEvent.click(later);
    expect(screen.getByText("Event 8")).toBeTruthy();
    expect(screen.queryByText("Event 1")).toBeNull();
    fireEvent.click(later);
    expect(screen.getByText("Event 16")).toBeTruthy();
    expect(later.disabled).toBe(true);
    expect(
      screen.getByRole("navigation", { name: "Calendar day pages" }).textContent,
    ).toContain("page 3 of 3");
    fireEvent.click(earlier);
    expect(screen.getByText("Event 8")).toBeTruthy();
  });

  it("does not page a short calendar", () => {
    const payload = sixteenDayPayload();
    setOk({ ...payload, rows: payload.rows.slice(0, 3) });
    render(<ECOPane code="ECO" />);
    expect(screen.queryByRole("button", { name: "Later days" })).toBeNull();
    expect(screen.getByText("Event 3")).toBeTruthy();
  });

  it("keeps every row in the CSV export, not only the visible page", () => {
    setOk(sixteenDayPayload());
    render(<ECOPane code="ECO" />);
    expect(screen.getByText(/16 rows · the calendar groups by day/)).toBeTruthy();
  });
});

describe("ECO per-cell source tooltip", () => {
  it("names the provider and fetched time on each value cell", () => {
    setOk(sixteenDayPayload());
    const { container } = render(<ECOPane code="ECO" />);
    const titled = container.querySelectorAll(`span[title="econ.nasdaq · ${FETCHED}"]`);
    // Actual, forecast and previous are titled on each of the seven visible rows.
    expect(titled.length).toBe(7 * 3);
  });
});
