/**
 * ECO pane — Awareness v2 fields (lane uical): release-state pills, frozen source,
 * sources line, market-implied cards and the dataset freshness strip.
 *
 * Rows are trimmed from the live ECO payload (ui-samples/ECO.json) with the v2 keys.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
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

const HOUR = 3_600_000;
const future = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();
const past = (hours: number) => new Date(Date.now() - hours * HOUR).toISOString();

const META = {
  generated_at: past(0.1),
  providers: [{ provider: "econ.mql5", status: "ok", last_ok_at: past(0.1) }],
};

function v2Row(overrides: Record<string, unknown>) {
  return {
    all_day: false,
    currency: "USD",
    country: "US",
    importance: 3,
    actual: null,
    forecast: null,
    previous: null,
    revised: null,
    actual_value: null,
    forecast_value: null,
    previous_value: null,
    unit: null,
    surprise: null,
    surprise_direction: null,
    surprise_z: null,
    consensus_source: null,
    market_implied: null,
    actual_note: null,
    stale: false,
    stale_note: null,
    is_past: false,
    is_central_bank: false,
    description: null,
    category: "other",
    ...overrides,
  };
}

function setOk(payload: Record<string, unknown>) {
  setMockFn({
    state: "ok",
    data: { data: { status: "ok", holidays: [], meta: META, ...payload }, sources: ["awareness:econ"], elapsed_ms: 12 },
  });
}

beforeEach(() => {
  setMockFn({ state: "idle" });
  window.localStorage.clear();
});

afterEach(() => cleanup());

describe("ECOPane release state (actual_state)", () => {
  it("labels each actual_state as text and marks the dashed states", () => {
    setOk({
      rows: [
        v2Row({ id: "r1", date: past(3), event: "Retail Sales", status: "released", actual_state: "released", actual: "0.4%", forecast: "0.3%", surprise: 0.1, surprise_direction: "above", unit: "%" }),
        v2Row({ id: "r2", date: future(40), event: "Jobless Claims", status: "scheduled", actual_state: "awaiting" }),
        v2Row({ id: "r3", date: past(5), event: "Durable Goods", status: "scheduled", actual_state: "unavailable", actual_note: "no print from the source" }),
        v2Row({ id: "r4", date: past(9), event: "Pending Home Sales", status: "scheduled", actual_state: "past_no_actual" }),
      ],
    });
    render(<ECOPane code="ECO" />);
    expect(screen.getByText("released", { selector: ".aw-state" })).toBeTruthy();
    expect(screen.getByText("awaiting", { selector: ".aw-state" })).toBeTruthy();
    const unavailable = screen.getByText("actual unavailable", { selector: ".aw-state" });
    expect(unavailable.className).toContain("aw-state--dashed");
    expect(unavailable.getAttribute("title")).toBe("no print from the source");
    const noActual = screen.getByText("no actual yet", { selector: ".aw-state" });
    expect(noActual.className).toContain("aw-state--dashed");
  });

  it("shows only the cancelled marker when a cancelled row carries actual_state awaiting", () => {
    setOk({
      rows: [v2Row({ id: "x1", date: future(40), event: "Cancelled Print", status: "cancelled", actual_state: "awaiting" })],
    });
    const { container } = render(<ECOPane code="ECO" />);
    const row = screen.getByTestId("eco-row");
    const cancelled = container.querySelectorAll<HTMLElement>(".aw-state[data-state='cancelled']");
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]?.textContent).toBe("cancelled");
    expect(container.querySelector(".aw-state[data-state='awaiting']")).toBeNull();
    expect(container.querySelectorAll(".aw-state")).toHaveLength(1);
    expect(row.textContent).not.toMatch(/awaiting|pending/i);
  });

  it("falls back to status only when actual_state is absent", () => {
    setOk({
      rows: [
        v2Row({ id: "s1", date: past(3), event: "Old Released", status: "released", actual: "1%", unit: "%" }),
        v2Row({ id: "s2", date: future(40), event: "Old Scheduled", status: "scheduled" }),
      ],
    });
    render(<ECOPane code="ECO" />);
    expect(screen.getByText("released", { selector: ".aw-state" })).toBeTruthy();
    expect(screen.getByText("awaiting", { selector: ".aw-state" })).toBeTruthy();
  });

  it("shows a frozen-source pill whose title and source line are stale_note", () => {
    const note = "frozen: last copy from econ.forexfactory is 9 days old";
    setOk({
      rows: [
        v2Row({ id: "f1", date: past(30), event: "Old Print", status: "scheduled", actual_state: "past_no_actual", stale: true, stale_note: note }),
      ],
    });
    render(<ECOPane code="ECO" />);
    const pill = screen.getByText("frozen source", { selector: ".aw-state" });
    expect(pill.className).toContain("aw-state--frozen");
    expect(pill.getAttribute("title")).toBe(note);
    expect(screen.getByText(note, { selector: ".aw-cal__note" })).toBeTruthy();
  });

  it("shows no frozen-source pill for a fresh row", () => {
    setOk({
      rows: [v2Row({ id: "f2", date: future(30), event: "Fresh Print", status: "scheduled", actual_state: "awaiting", stale: false })],
    });
    render(<ECOPane code="ECO" />);
    expect(screen.queryByText("frozen source")).toBeNull();
  });

  it("renders the sources line joined with a middle dot plus the consensus source", () => {
    setOk({
      rows: [
        v2Row({
          id: "src1",
          date: future(30),
          event: "ADP Employment",
          status: "scheduled",
          actual_state: "awaiting",
          consensus_source: "mql5",
          sources: [{ provider: "fredcal" }, { provider: "mql5" }],
        }),
      ],
    });
    render(<ECOPane code="ECO" />);
    expect(screen.getByText("fredcal · mql5 · consensus: mql5", { selector: ".aw-cal__src" })).toBeTruthy();
  });

  it("colours the actual only when a print exists", () => {
    setOk({
      rows: [
        v2Row({ id: "c1", date: past(2), event: "Beat Print", status: "released", actual_state: "released", actual: "2.0%", surprise: 0.2, surprise_direction: "above", unit: "%" }),
        v2Row({ id: "c2", date: future(20), event: "Pending Print", status: "scheduled", actual_state: "awaiting", actual: null, surprise_direction: "above", surprise_z: 1.2 }),
      ],
    });
    render(<ECOPane code="ECO" />);
    const rows = Array.from(document.querySelectorAll<HTMLElement>("[data-testid='eco-row']"));
    const beat = rows.find((r) => r.textContent?.includes("Beat Print"))!;
    const pending = rows.find((r) => r.textContent?.includes("Pending Print"))!;
    expect(beat.querySelector(".aw-eco__actual--above")).not.toBeNull();
    expect(pending.querySelector(".aw-eco__actual--above")).toBeNull();
  });
});

describe("ECOPane market-implied cards", () => {
  const implied = {
    provider: "kalshi",
    series: "KXPAYROLLS",
    event_ticker: "KXPAYROLLS-26NOV",
    median: 93.33333333333334,
    expected: 97.43749999999999,
    unit: "K",
    close_time: "2026-12-04T13:29:00+00:00",
    url: "https://api.elections.kalshi.com/trade-api/v2/events?series_ticker=KXPAYROLLS",
    as_of: "2026-11-29T01:50:00.602680+00:00",
  };

  it("shows the median with its unit, the mean, the release time and a Kalshi link", () => {
    setOk({
      rows: [v2Row({ id: "m1", date: future(60), event: "ADP Nonfarm Employment Change", status: "scheduled", actual_state: "awaiting", market_implied: implied })],
    });
    render(<ECOPane code="ECO" />);
    const card = screen.getByTestId("market-implied-card");
    expect(card.textContent).toContain("ADP Nonfarm Employment Change");
    expect(card.textContent).toContain("US");
    expect(card.querySelector(".aw-implied__median")!.textContent).toBe("93.33");
    expect(card.querySelector(".aw-implied__unit")!.textContent).toBe("K");
    expect(card.textContent).toContain("mean 97.44K");
    expect(card.textContent).toContain("Release ");
    const link = card.querySelector("a") as HTMLAnchorElement;
    expect(link.textContent).toBe("Kalshi");
    expect(link.getAttribute("href")).toBe(implied.url);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(card.textContent).toContain("as of 2026-11-29 01:50 UTC");
  });

  it("shows Kalshi as plain text when the url is not http(s)", () => {
    setOk({
      rows: [v2Row({ id: "m2", date: future(60), event: "Payrolls", status: "scheduled", actual_state: "awaiting", market_implied: { ...implied, url: "javascript:alert(1)" } })],
    });
    render(<ECOPane code="ECO" />);
    const card = screen.getByTestId("market-implied-card");
    expect(card.querySelector("a")).toBeNull();
    expect(card.textContent).toContain("Kalshi");
  });

  it("renders no card when market_implied is null", () => {
    setOk({
      rows: [v2Row({ id: "m3", date: future(60), event: "CPI", status: "scheduled", actual_state: "awaiting", market_implied: null })],
    });
    render(<ECOPane code="ECO" />);
    expect(screen.queryByTestId("market-implied-card")).toBeNull();
    expect(screen.queryByText("Market-implied")).toBeNull();
  });

  it("shows no provider attribution when provider is missing, never the word Provider", () => {
    setOk({
      rows: [
        v2Row({
          id: "m4",
          date: future(60),
          event: "Payrolls",
          status: "scheduled",
          actual_state: "awaiting",
          market_implied: { ...implied, provider: null, url: null },
        }),
      ],
    });
    render(<ECOPane code="ECO" />);
    const card = screen.getByTestId("market-implied-card");
    expect(card.textContent).not.toContain("Provider");
    expect(card.textContent).not.toContain("Kalshi");
    expect(card.querySelector("a")).toBeNull();
  });
});

describe("ECOPane cancelled row", () => {
  it("shows cancelled once when a cancelled row carries no actual_state", () => {
    setOk({
      rows: [v2Row({ id: "c1", date: future(60), event: "Cancelled Print", status: "cancelled" })],
    });
    const { container } = render(<ECOPane code="ECO" />);
    const pills = Array.from(container.querySelectorAll(".aw-state")).filter(
      (el) => el.textContent === "cancelled",
    );
    expect(pills).toHaveLength(1);
    expect(container.querySelectorAll("[data-state='cancelled']")).toHaveLength(1);
  });
});

describe("ECOPane dataset freshness strip", () => {
  it("passes dataset_freshness to the health strip so a stale dataset warns", () => {
    setOk({
      rows: [v2Row({ id: "d1", date: future(30), event: "CPI", status: "scheduled", actual_state: "awaiting" })],
      dataset_freshness: [
        { dataset: "econ", status: "stale", reason: "no provider update", newest_at: past(5), source: "awareness:/status", live: true },
      ],
    });
    render(<ECOPane code="ECO" />);
    expect(screen.getByText(/econ data stale/)).toBeTruthy();
  });
});
