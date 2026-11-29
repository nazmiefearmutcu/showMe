/**
 * POLY market browser: paging, tag chips, sort, events mode, end-date window,
 * minimum-liquidity slider, debounced search and honest gaps.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { POLYPane } from "./POLY";

const { mockState, useFunctionSpy } = vi.hoisted(() => ({
  mockState: {
    state: "ok" as "idle" | "loading" | "ok" | "error",
    data: undefined as unknown,
    error: null as Error | null,
  },
  useFunctionSpy: vi.fn(),
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: unknown) => {
    useFunctionSpy(args);
    return {
      state: mockState.state,
      data: mockState.data,
      error: mockState.error,
      refetch: vi.fn(),
    };
  },
}));

vi.mock("@/lib/useVisibilityTick", () => ({
  useVisibilityTick: () => 0,
}));

function lastParams(): Record<string, unknown> {
  const last = useFunctionSpy.mock.calls.at(-1)?.[0] as { params: Record<string, unknown> };
  return last.params;
}

function binaryRows(
  slug: string,
  question: string,
  liquidity: number | null,
  end = "2099-06-01T00:00:00Z",
) {
  return [
    {
      market_id: slug,
      question,
      outcome: "YES",
      price: 0.62,
      implied_prob: 62,
      liquidity_usd: liquidity,
      end_date: end,
      source: "polymarket_gamma",
    },
    {
      market_id: slug,
      question,
      outcome: "NO",
      price: 0.38,
      implied_prob: 38,
      liquidity_usd: liquidity,
      end_date: end,
      source: "polymarket_gamma",
    },
  ];
}

function payload(extra: Record<string, unknown> = {}) {
  return {
    data: {
      status: "ok",
      data_mode: "delayed_reference",
      exchange: "polymarket",
      mode: "markets",
      sort: "volume",
      offset: 0,
      limit: 20,
      total: 45,
      total_is_lower_bound: false,
      has_more: true,
      liquidity_floor_removed: 0,
      min_liquidity_usd: 10000,
      tags: [
        { id: 1, label: "Sports", slug: "sports" },
        { id: 2, label: "Politics", slug: "politics" },
      ],
      rows: binaryRows("fed-cut", "Will the Fed cut?", 50000),
      markets: [{ slug: "fed-cut", question: "Will the Fed cut?", kind: "market" }],
      as_of: "2026-11-29T10:00:00+00:00",
      ...extra,
    },
    sources: ["polymarket"],
    warnings: [],
  };
}

beforeEach(() => {
  window.localStorage.clear();
  mockState.state = "ok";
  mockState.data = payload();
  mockState.error = null;
  useFunctionSpy.mockClear();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("POLY browser paging", () => {
  it("shows the visible range and total from the backend window", () => {
    render(<POLYPane code="POLY" />);
    expect(screen.getByTestId("poly-page-range").textContent).toBe("1–1 of 45");
  });

  it("marks the total as a lower bound when the scan cap was reached", () => {
    mockState.data = payload({ total_is_lower_bound: true });
    render(<POLYPane code="POLY" />);
    expect(screen.getByTestId("poly-page-range").textContent).toContain("45+");
  });

  it("advances the offset by one page on Next and disables Prev on the first page", () => {
    render(<POLYPane code="POLY" />);
    expect(
      (screen.getByRole("button", { name: "Previous page" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect(lastParams().offset).toBe(20);
    expect(lastParams().limit).toBe(20);
  });

  it("disables Next when the backend reports no further page", () => {
    mockState.data = payload({ has_more: false, total: 1 });
    render(<POLYPane code="POLY" />);
    expect(
      (screen.getByRole("button", { name: "Next page" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  it("returns to the first page when a filter changes", () => {
    render(<POLYPane code="POLY" />);
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect(lastParams().offset).toBe(20);
    fireEvent.change(screen.getByLabelText("Status"), { target: { value: "closed" } });
    expect(lastParams().offset).toBe(0);
  });
});

describe("POLY browser tags and mode", () => {
  it("renders the Gamma tags as chips and filters by the chosen tag", () => {
    render(<POLYPane code="POLY" />);
    const group = screen.getByRole("group", { name: "Tags" });
    fireEvent.click(within(group).getByRole("button", { name: "Politics" }));
    expect(lastParams().tag_id).toBe(2);
    expect(
      within(group).getByRole("button", { name: "Politics" }).getAttribute("aria-pressed"),
    ).toBe("true");
    fireEvent.click(within(group).getByRole("button", { name: "All" }));
    expect(lastParams()).not.toHaveProperty("tag_id");
  });

  it("switches to events mode and sends mode=events", () => {
    render(<POLYPane code="POLY" />);
    fireEvent.click(screen.getByRole("tab", { name: "Events" }));
    expect(lastParams().mode).toBe("events");
  });

  it("hides mode and tag controls for Kalshi, which has neither", () => {
    render(<POLYPane code="POLY" />);
    fireEvent.click(screen.getByRole("tab", { name: "Kalshi" }));
    expect(screen.queryByRole("tab", { name: "Events" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Tags" })).toBeNull();
    expect(lastParams().exchange).toBe("kalshi");
    expect(lastParams()).not.toHaveProperty("tag_id");
  });
});

describe("POLY browser sort, end window and liquidity", () => {
  it("offers a Date sort and sends it to the backend", () => {
    render(<POLYPane code="POLY" />);
    fireEvent.click(screen.getByRole("tab", { name: "Date" }));
    expect(lastParams().sort).toBe("date");
  });

  it("sends an end_before date for the end-date window", () => {
    render(<POLYPane code="POLY" />);
    fireEvent.change(screen.getByLabelText("Ends"), { target: { value: "7d" } });
    const endBefore = String(lastParams().end_before);
    expect(endBefore).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const days = (Date.parse(endBefore) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(5);
    expect(days).toBeLessThan(9);
  });

  it("commits the liquidity slider after it settles and names the floor in the notice", () => {
    vi.useFakeTimers();
    mockState.data = payload({ liquidity_floor_removed: 3, min_liquidity_usd: 25000 });
    render(<POLYPane code="POLY" />);
    fireEvent.change(screen.getByRole("slider", { name: "Minimum liquidity" }), {
      target: { value: "25000" },
    });
    expect(lastParams().min_liquidity_usd).toBe(10000);
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(lastParams().min_liquidity_usd).toBe(25000);
    expect(screen.getByTestId("poly-floor-removed").textContent).toContain(
      "3 markets below",
    );
  });

  it("discloses markets hidden by the end-date window", () => {
    mockState.data = payload({ end_window_removed: 4, end_before: "2026-12-31" });
    render(<POLYPane code="POLY" />);
    expect(screen.getByTestId("poly-end-removed").textContent).toContain(
      "4 markets are hidden",
    );
  });
});

describe("POLY browser search", () => {
  it("applies the topic as you type after the debounce, without a Search click", () => {
    vi.useFakeTimers();
    render(<POLYPane code="POLY" />);
    fireEvent.change(screen.getByLabelText("Topic"), { target: { value: "fed" } });
    expect(lastParams()).not.toHaveProperty("query");
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(lastParams().query).toBe("fed");
  });
});

describe("POLY browser honest gaps and events", () => {
  it("shows a dash, never zero, for a market with no published liquidity", () => {
    mockState.data = payload({
      rows: binaryRows("quiet", "Quiet market?", null),
      markets: [{ slug: "quiet", question: "Quiet market?", kind: "market", liquidity: null }],
    });
    render(<POLYPane code="POLY" />);
    expect(screen.getByText("Liq —")).toBeTruthy();
    expect(screen.queryByText("Liq $0")).toBeNull();
  });

  it("renders an event as its sub-market outcomes, not a fabricated YES/NO pair", () => {
    mockState.data = payload({
      rows: [
        {
          market_id: "race",
          question: "Who wins the race?",
          outcome: "Alice",
          price: 0.55,
          implied_prob: 55,
          liquidity_usd: 90000,
          end_date: "2099-06-01T00:00:00Z",
          source: "polymarket_gamma",
          kind: "event",
        },
        {
          market_id: "race",
          question: "Who wins the race?",
          outcome: "Bob",
          price: 0.3,
          implied_prob: 30,
          liquidity_usd: 90000,
          end_date: "2099-06-01T00:00:00Z",
          source: "polymarket_gamma",
          kind: "event",
        },
      ],
      markets: [
        {
          slug: "race",
          question: "Who wins the race?",
          kind: "event",
          sub_market_count: 2,
        },
      ],
    });
    render(<POLYPane code="POLY" />);
    // The card pill and the KPI caption both name the sub-market count.
    expect(screen.getAllByText("2 sub-markets").length).toBeGreaterThan(0);
    expect(screen.getByText("Alice")).toBeTruthy();
    expect(screen.getByText("Bob")).toBeTruthy();
    // An event card has no Detail control: the detail drawer is market-only.
    expect(screen.queryByRole("button", { name: "Detail" })).toBeNull();
  });

  it("keeps the floor notice visible when the filtered list is empty", () => {
    mockState.data = payload({
      rows: [],
      markets: [],
      liquidity_floor_removed: 2,
      total: 0,
      has_more: false,
    });
    render(<POLYPane code="POLY" />);
    expect(screen.getByTestId("poly-floor-removed")).toBeTruthy();
  });
});
