/**
 * Macro panes TAUC, WIRP, BTMM and ECO: LATEST / CHG VS PREV cards, the all-rows
 * CSV export, the offline last-good banner and the pure series helpers each
 * pane feeds into the shared kit.
 *
 * `useFunction` is mocked so each test drives one payload and one state.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import * as gridCsv from "@/design-system/grid-csv";
import { TAUCPane, numericOrNull, yieldSeriesFromRows } from "./TAUC";
import { WIRPPane, impliedObservations } from "./WIRP";
import { BTMMPane, policyObservations } from "./BTMM";
import { ECOPane, latestReleaseFromRows } from "./ECO";

interface MockState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown; sources?: string[]; fetched_at?: string; warnings?: string[] };
  error?: Error | null;
}

const mock: MockState = { state: "ok", data: undefined, error: null };
const refetchSpy = vi.fn();

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mock.state,
    data: mock.data,
    error: mock.error,
    refetch: refetchSpy,
  }),
}));

vi.mock("@/design-system/grid-csv", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/design-system/grid-csv")>();
  return { ...actual, downloadGridCsv: vi.fn(() => true) };
});

function setMock(next: Partial<MockState>) {
  Object.assign(mock, { state: "ok", data: undefined, error: null }, next);
}

const FETCHED = "2026-11-29T09:00:00Z";

function auctionRows(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    auction_date: `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00`,
    security_type: i % 2 === 0 ? "Bill" : "Note",
    term: "4-Week",
    cusip: `CUSIP${i}`,
    offering_amount: 1_000_000_000 + i,
    high_yield: i % 2 === 0 ? String(4 + i / 100) : null,
    status: "upcoming",
  }));
}

beforeEach(() => {
  refetchSpy.mockReset();
  vi.mocked(gridCsv.downloadGridCsv).mockClear();
});

afterEach(() => {
  cleanup();
});

describe("TAUC helpers and pane", () => {
  it("yield history is the type of the most recent yielding auction, with gaps dropped", () => {
    const rows = [
      { auction_date: "2026-01-05", security_type: "Bill", high_yield: "4.1" },
      { auction_date: "2026-02-05", security_type: "Note", high_yield: "4.0" },
      { auction_date: "2026-03-05", security_type: "Bill", high_yield: "4.05" },
      { auction_date: "2026-04-01", security_type: "Bill", high_yield: null },
    ] as never;
    expect(yieldSeriesFromRows(rows)).toEqual([
      { date: "2026-01-05", value: 4.1 },
      { date: "2026-03-05", value: 4.05 },
    ]);
  });

  it("upcoming auctions carry no yield, so there is no series to chart", () => {
    expect(
      yieldSeriesFromRows([
        { auction_date: "2026-05-01", security_type: "Bill", high_yield: null },
      ] as never),
    ).toEqual([]);
  });

  it("numbers from the provider: blanks are null, never zero", () => {
    expect(numericOrNull("")).toBeNull();
    expect(numericOrNull("1,234.5")).toBe(1234.5);
    expect(numericOrNull(null)).toBeNull();
    expect(numericOrNull(Number.NaN)).toBeNull();
  });

  it("exports every row as CSV, not only the first page", () => {
    setMock({
      data: {
        data: {
          status: "ok",
          summary: { source_mode: "treasurydirect" },
          rows: auctionRows(30),
        },
        sources: ["treasurydirect"],
        fetched_at: FETCHED,
      },
    });
    render(<TAUCPane code="TAUC" />);
    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    const [, csv] = vi.mocked(gridCsv.downloadGridCsv).mock.calls[0]!;
    expect(csv.split("\n")).toHaveLength(31);
  });

  it("keeps the last good table on screen when the provider goes offline", () => {
    setMock({
      data: {
        data: {
          status: "ok",
          summary: { source_mode: "treasurydirect" },
          rows: auctionRows(3),
        },
        sources: ["treasurydirect"],
        fetched_at: FETCHED,
      },
    });
    const { rerender } = render(<TAUCPane code="TAUC" />);
    setMock({ state: "error", data: undefined, error: new Error("offline") });
    rerender(<TAUCPane code="TAUC" />);
    expect(screen.getByText(/Showing the last cached copy/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.queryByText("Function error")).toBeNull();
  });

  it("shows the function error when nothing was ever loaded", () => {
    setMock({ state: "error", data: undefined, error: new Error("boom") });
    render(<TAUCPane code="TAUC" />);
    expect(screen.getByText("Function error")).toBeTruthy();
  });
});

describe("WIRP helpers and pane", () => {
  it("implied moves become observations, skipping meetings with no finite move", () => {
    const obs = impliedObservations([
      { date: "2026-01-28", implied_change_bp: -10 },
      { date: "2026-03-18", implied_change_bp: undefined },
      { date: "2026-06-17", implied_change_bp: -25 },
    ]);
    expect(obs).toEqual([
      { date: "2026-01-28", value: -10 },
      { date: "2026-06-17", value: -25 },
    ]);
  });

  it("renders the LATEST and CHG cards for the implied move", () => {
    setMock({
      data: {
        data: {
          source_mode: "cme_fedwatch",
          rows: [
            {
              date: "2026-01-28",
              cut_25bp: 0.2,
              hold: 0.7,
              hike_25bp: 0.1,
              implied_change_bp: -10,
            },
            {
              date: "2026-03-18",
              cut_25bp: 0.3,
              hold: 0.6,
              hike_25bp: 0.1,
              implied_change_bp: -20,
            },
          ],
        },
        sources: ["cme_fedwatch"],
        fetched_at: FETCHED,
      },
    });
    render(<WIRPPane code="WIRP" />);
    const cards = screen.getByTestId("wirp-latest-change");
    expect(cards.textContent).toContain("LATEST");
    expect(cards.textContent).toContain("-20");
    expect(cards.textContent).toContain("−10");
  });
});

describe("BTMM helpers and pane", () => {
  it("uses the rate history when it has two points, else the stored previous and current rate", () => {
    expect(
      policyObservations({
        history: [
          { date: "2026-01-01", policy_rate: 4.5 },
          { date: "2026-02-01", policy_rate: 4.25 },
        ],
      } as never),
    ).toEqual([
      { date: "2026-01-01", value: 4.5 },
      { date: "2026-02-01", value: 4.25 },
    ]);
    expect(
      policyObservations({
        policy_rate: 4.0,
        as_of: "2026-03-01",
        previous_rate: 4.25,
        previous_date: "2026-02-01",
        history: [],
      } as never),
    ).toEqual([
      { date: "2026-02-01", value: 4.25 },
      { date: "2026-03-01", value: 4.0 },
    ]);
    expect(policyObservations(undefined)).toEqual([]);
  });

  it("exports every rate as CSV and shows a dash for a missing previous rate", () => {
    const rows = [
      {
        country: "Japan",
        central_bank: "BoJ",
        currency: "JPY",
        policy_rate: 0.5,
        as_of: "2026-10-30",
        previous_rate: null,
        previous_date: null,
        change_bp: null,
        source: "BIS",
      },
      ...Array.from({ length: 30 }, (_, i) => ({
        country: `C${i}`,
        policy_rate: i,
        as_of: "2026-10-30",
        source: "BIS",
      })),
    ];
    setMock({
      data: {
        data: { rows, as_of: "2026-10-30" },
        sources: ["BIS CBPOL"],
        fetched_at: FETCHED,
      },
    });
    render(<BTMMPane code="BTMM" />);
    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    const [, csv] = vi.mocked(gridCsv.downloadGridCsv).mock.calls[0]!;
    const lines = csv.split("\n");
    expect(lines).toHaveLength(32);
    expect(lines[1]).toContain("Japan,BoJ,JPY,");
  });
});

describe("ECO helpers and pane", () => {
  it("the latest release is the most recent actual, with its own previous reading", () => {
    const release = latestReleaseFromRows([
      {
        date: "2026-11-10T13:30:00Z",
        event: "CPI",
        country: "US",
        actual_value: 3.1,
        previous_value: 3.0,
      },
      {
        date: "2026-11-20T13:30:00Z",
        event: "Payrolls",
        country: "US",
        actual_value: 180,
        previous_value: 190,
      },
      {
        date: "2026-12-01T13:30:00Z",
        event: "Future",
        country: "US",
        actual_value: null,
        previous_value: 1,
      },
    ] as never);
    expect(release).toMatchObject({
      event: "Payrolls",
      actual: 180,
      previous: 190,
      change: -10,
    });
  });

  it("a release without a previous reading has no change, never zero", () => {
    const release = latestReleaseFromRows([
      { date: "2026-11-20T13:30:00Z", event: "X", actual_value: 2, previous_value: null },
    ] as never);
    expect(release?.change).toBeNull();
  });

  it("no released actual means no release, so the cards read dashes", () => {
    expect(
      latestReleaseFromRows([
        { date: "2026-11-20T13:30:00Z", actual_value: null },
      ] as never),
    ).toBeNull();
  });

  it("renders the release cards and keeps the calendar when the feed is offline", () => {
    setMock({
      data: {
        data: {
          status: "ok",
          rows: [
            {
              id: "1",
              date: "2026-11-20T13:30:00Z",
              country: "US",
              currency: "USD",
              event: "Payrolls",
              importance: 3,
              actual_value: 180,
              previous_value: 190,
              status: "released",
            },
          ],
          holidays: [],
          holidays_status: "ok",
        },
        sources: ["awareness"],
        fetched_at: FETCHED,
      },
    });
    const { rerender } = render(<ECOPane code="ECO" />);
    expect(screen.getByLabelText("ECO latest release")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Export CSV" })).toBeTruthy();
    setMock({ state: "error", data: undefined, error: new Error("down") });
    rerender(<ECOPane code="ECO" />);
    expect(screen.getByText(/Showing the last cached copy/)).toBeTruthy();
  });
});
