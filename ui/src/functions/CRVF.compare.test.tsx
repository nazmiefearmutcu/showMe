/**
 * CRVF: keyless official curves (EA, JP, CA) and the Compare overlay.
 *
 * The pane sends `country` for the primary curve and `compare` for the chosen
 * overlays (never the primary itself). An official curve is labelled with its
 * publisher, not as FRED or as the computed model. A failed overlay is named
 * in the note and left off the chart.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { CRVFPane } from "./CRVF";

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown; sources?: string[]; elapsed_ms?: number; warnings?: string[] };
  error?: Error | null;
}

const mockFn: MockFnState = { state: "idle", data: undefined, error: null };
let lastParams: Record<string, unknown> | undefined;

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params?: Record<string, unknown> }) => {
    lastParams = args.params;
    return {
      state: mockFn.state,
      data: mockFn.data,
      error: mockFn.error ?? null,
      refetch: vi.fn(),
    };
  },
}));

const JP_ROWS = [
  { country: "JP", tenor: "1Y", tenor_years: 1, yield: 0.72, as_of: "2026-11-28" },
  { country: "JP", tenor: "2Y", tenor_years: 2, yield: 0.92, as_of: "2026-11-28" },
  { country: "JP", tenor: "10Y", tenor_years: 10, yield: 1.84, as_of: "2026-11-28" },
  { country: "JP", tenor: "30Y", tenor_years: 30, yield: 3.2, as_of: "2026-11-28" },
];

function officialPayload() {
  return {
    data: {
      rows: JP_ROWS,
      curve: JP_ROWS,
      summary: {
        country: "JP",
        tenors: 4,
        source_mode: "sovereign_official",
        source_label: "Japan: Ministry of Finance JGB yields",
        as_of: "2026-11-28",
        latest_10y: 1.84,
      },
      curves: [
        {
          id: "today",
          label: "Japan latest",
          source: "Japan: Ministry of Finance JGB yields",
          target_date: "2026-11-28",
          available_tenors: 4,
          points: JP_ROWS.map((r) => ({
            tenor: r.tenor,
            tenor_years: r.tenor_years,
            yield: r.yield,
            as_of: r.as_of,
          })),
        },
        {
          id: "ea-latest",
          label: "Euro area AAA (ECB) latest",
          source: "Euro area AAA (ECB): ECB AAA government spot curve (Svensson)",
          target_date: "2026-11-28",
          available_tenors: 1,
          points: [{ tenor: "10Y", tenor_years: 10, yield: 2.72, as_of: "2026-11-28" }],
        },
      ],
      compare_status: [
        { id: "EA", status: "ok", tenors: 1, as_of: "2026-11-28" },
        {
          id: "CA",
          status: "provider_unavailable",
          reason: "Canada latest unavailable (HTTP 503)",
        },
      ],
      methodology: "",
      field_dictionary: {},
    },
    sources: ["mof_jgb", "ecb_aaa"],
    warnings: [],
  };
}

beforeEach(() => {
  mockFn.state = "idle";
  mockFn.data = undefined;
  mockFn.error = null;
  lastParams = undefined;
});

afterEach(() => {
  cleanup();
});

describe("CRVF pane — compare overlay", () => {
  it("offers the overlay curves except the primary country", () => {
    render(<CRVFPane code="CRVF" symbol="US10Y" />);
    const group = screen.getByRole("group", { name: "Compare curves" });
    const chips = Array.from(group.querySelectorAll("button")).map((b) => b.textContent);
    expect(chips).toEqual(["EA", "JP", "CA"]);
  });

  it("sends the chosen overlays as compare and drops the primary from them", () => {
    render(<CRVFPane code="CRVF" symbol="US10Y" />);
    fireEvent.change(screen.getByRole("combobox", { name: "Country" }), {
      target: { value: "JP" },
    });
    const group = screen.getByRole("group", { name: "Compare curves" });
    const chips = Array.from(group.querySelectorAll("button"));
    // JP is the primary now, so it is not offered as an overlay.
    expect(chips.map((b) => b.textContent)).toEqual(["US", "EA", "CA"]);
    fireEvent.click(chips.find((b) => b.textContent === "EA")!);
    expect(lastParams).toEqual({ country: "JP", compare: ["EA"] });
    expect(screen.getByRole("button", { name: "EA" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("toggles an overlay off again", () => {
    render(<CRVFPane code="CRVF" symbol="US10Y" />);
    const ea = screen.getByRole("button", { name: "EA" });
    fireEvent.click(ea);
    expect(lastParams).toEqual({ compare: ["EA"] });
    fireEvent.click(screen.getByRole("button", { name: "EA" }));
    expect(lastParams).toBeUndefined();
  });

  it("labels an official curve with its publisher and never as the computed model", () => {
    render(<CRVFPane code="CRVF" symbol="JP10Y" />);
    mockFn.state = "ok";
    mockFn.data = officialPayload();
    cleanup();
    render(<CRVFPane code="CRVF" symbol="JP10Y" />);
    expect(screen.getByText("Yield Curve — JP")).toBeInTheDocument();
    expect(screen.getByText(/official live/i)).toBeInTheDocument();
    expect(screen.queryByText(/Computed-model curve/i)).toBeNull();
    expect(screen.queryByText(/FRED live/i)).toBeNull();
  });

  it("names the overlay that could not be drawn and why", () => {
    mockFn.state = "ok";
    mockFn.data = officialPayload();
    render(<CRVFPane code="CRVF" symbol="JP10Y" />);
    expect(
      screen.getByText(/Not drawn: CA \(Canada latest unavailable \(HTTP 503\)\)/),
    ).toBeInTheDocument();
  });
});

describe("CRVF pane — drawn curves name their publishers", () => {
  it("labels the overlay with the source of every curve it draws, not only the primary's", () => {
    mockFn.state = "ok";
    mockFn.data = officialPayload();
    render(<CRVFPane code="CRVF" symbol="JP10Y" />);
    const sourced = screen.getAllByText(
      (_, el) =>
        !!el?.textContent?.startsWith("Source:") &&
        el.textContent.includes("Japan: Ministry of Finance JGB yields") &&
        el.textContent.includes("Euro area AAA (ECB)"),
    );
    expect(sourced.length).toBeGreaterThan(0);
  });
});
