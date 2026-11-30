/**
 * CRVF lookback presets and start/end dates (surface-control-panel).
 *
 * The Period row sends `lookback`, `start_date` and `end_date` only when chosen,
 * so the default request is unchanged. A dated view names its anchor and
 * comparison dates, and any input the backend ignored is shown, not hidden.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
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

beforeEach(() => {
  mockFn.state = "idle";
  mockFn.data = undefined;
  lastParams = undefined;
});

afterEach(() => {
  cleanup();
});

const period = () => within(screen.getByRole("group", { name: "Period" }));

const okPayload = (dateRange?: unknown) => {
  mockFn.state = "ok";
  mockFn.data = {
    data: {
      rows: [
        { country: "US", tenor: "10Y", tenor_years: 10, yield: 4.2, as_of: "2026-06-10" },
      ],
      curve: [
        { country: "US", tenor: "10Y", tenor_years: 10, yield: 4.2, as_of: "2026-06-10" },
      ],
      summary: {
        country: "US",
        tenors: 1,
        source_mode: "fred",
        as_of: "2026-06-10",
        snapshot_anchor: "2026-06-10",
      },
      curves: [],
      compare_status: [],
      date_range: dateRange,
    },
    sources: ["fred"],
  };
};

describe("CRVF pane — lookback presets", () => {
  it("offers the five lookback presets, none pressed by default", () => {
    render(<CRVFPane code="CRVF" symbol="US10Y" />);
    for (const preset of ["1D", "5D", "1M", "3M", "1Y"]) {
      expect(period().getByRole("button", { name: preset })).toHaveAttribute(
        "aria-pressed",
        "false",
      );
    }
    expect(lastParams).toBeUndefined();
  });

  it("sends the chosen lookback, and a second press clears it", () => {
    render(<CRVFPane code="CRVF" symbol="US10Y" />);
    fireEvent.click(period().getByRole("button", { name: "1Y" }));
    expect(lastParams).toEqual({ lookback: "1Y" });
    expect(period().getByRole("button", { name: "1Y" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.click(period().getByRole("button", { name: "1Y" }));
    expect(lastParams).toBeUndefined();
  });

  it("switches the lookback to another preset", () => {
    render(<CRVFPane code="CRVF" symbol="US10Y" />);
    fireEvent.click(period().getByRole("button", { name: "3M" }));
    fireEvent.click(period().getByRole("button", { name: "5D" }));
    expect(lastParams).toEqual({ lookback: "5D" });
    expect(period().getByRole("button", { name: "3M" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
  });
});

describe("CRVF pane — start and end dates", () => {
  it("sends start_date and end_date when chosen, and Clear dates resets both", () => {
    render(<CRVFPane code="CRVF" symbol="US10Y" />);
    fireEvent.change(screen.getByLabelText("Start date"), {
      target: { value: "2026-01-15" },
    });
    fireEvent.change(screen.getByLabelText("End date"), {
      target: { value: "2026-06-10" },
    });
    expect(lastParams).toEqual({ start_date: "2026-01-15", end_date: "2026-06-10" });
    fireEvent.click(period().getByRole("button", { name: "Clear dates" }));
    expect(lastParams).toBeUndefined();
    expect(screen.getByLabelText("Start date")).toHaveValue("");
    expect(screen.getByLabelText("End date")).toHaveValue("");
  });

  it("hides Clear dates until a lookback or date is chosen", () => {
    render(<CRVFPane code="CRVF" symbol="US10Y" />);
    expect(period().queryByRole("button", { name: "Clear dates" })).toBeNull();
    fireEvent.click(period().getByRole("button", { name: "1M" }));
    expect(period().getByRole("button", { name: "Clear dates" })).toBeInTheDocument();
  });
});

describe("CRVF pane — dated view notes", () => {
  it("names the anchor and comparison dates of a dated view", () => {
    render(<CRVFPane code="CRVF" symbol="US10Y" />);
    fireEvent.click(period().getByRole("button", { name: "1Y" }));
    okPayload({
      applied: true,
      lookback: "1Y",
      anchor_date: "2026-06-10",
      comparison_date: "2025-06-10",
      warnings: [],
    });
    cleanup();
    render(<CRVFPane code="CRVF" symbol="US10Y" />);
    const note = screen.getByTestId("crvf-date-note");
    expect(note).toHaveTextContent(
      "the curve as published on 2026-06-10, compared with 2025-06-10",
    );
  });

  it("shows the backend warning for an ignored lookback or date", () => {
    okPayload({
      applied: false,
      warnings: ["lookback=2Y is not a preset (use 1D, 5D, 1M, 3M, 1Y), so it is ignored."],
    });
    render(<CRVFPane code="CRVF" symbol="US10Y" />);
    expect(screen.getByTestId("crvf-date-note")).toHaveTextContent(
      "lookback=2Y is not a preset",
    );
  });

  it("does not render a date note when no dated view or ignored input exists", () => {
    okPayload({ applied: false, warnings: [] });
    render(<CRVFPane code="CRVF" symbol="US10Y" />);
    expect(screen.queryByTestId("crvf-date-note")).toBeNull();
  });

  it("offers Clear dates on an empty dated state", () => {
    mockFn.state = "ok";
    mockFn.data = {
      data: {
        status: "empty",
        reason:
          "No FRED US observation on or before 2026-12-20 within 7 days for any tenor.",
        rows: [],
        curve: [],
        summary: { country: "US", tenors: 0, source_mode: "fred" },
        date_range: { applied: true, end_date: "2026-12-20" },
      },
      sources: ["fred"],
    };
    render(<CRVFPane code="CRVF" symbol="US10Y" />);
    fireEvent.change(screen.getByLabelText("End date"), {
      target: { value: "2026-12-20" },
    });
    expect(
      screen.getByText(/No FRED US observation on or before 2026-12-20/),
    ).toBeInTheDocument();
    expect(period().getByRole("button", { name: "Clear dates" })).toBeInTheDocument();
  });
});

describe("CRVF pane — dated compare overlays", () => {
  it("sends the compare overlay together with a lookback, so it is drawn on the same dates", () => {
    render(<CRVFPane code="CRVF" symbol="US10Y" />);
    const compare = within(screen.getByRole("group", { name: "Compare curves" }));
    fireEvent.click(compare.getByRole("button", { name: "EA" }));
    fireEvent.click(period().getByRole("button", { name: "1Y" }));
    expect(lastParams).toEqual({ compare: ["EA"], lookback: "1Y" });
  });

  it("describes a dated overlay as drawn on the same dates, not as latest-only", () => {
    okPayload({
      applied: true,
      lookback: "1Y",
      anchor_date: "2026-11-05",
      comparison_date: "2025-11-05",
      warnings: [],
    });
    const payload = mockFn.data?.data as { curves?: unknown[]; compare_status?: unknown[] };
    payload.curves = [
      {
        id: "today",
        label: "As of 2026-11-05",
        source: "FRED DGS* Treasury curve",
        target_date: "2026-11-05",
        available_tenors: 1,
        points: [{ tenor: "10Y", tenor_years: 10, yield: 4.2, as_of: "2026-11-05" }],
      },
      {
        id: "ea-anchor",
        label: "Euro area AAA (ECB) as of 2026-11-05",
        source: "Euro area AAA (ECB): ECB AAA government spot curve (Svensson)",
        target_date: "2026-11-05",
        available_tenors: 1,
        points: [{ tenor: "10Y", tenor_years: 10, yield: 2.7, as_of: "2026-11-05" }],
      },
    ];
    payload.compare_status = [{ id: "EA", status: "ok", tenors: 1, as_of: "2026-11-05" }];
    render(<CRVFPane code="CRVF" symbol="US10Y" />);
    expect(screen.getByText(/Dated curves use each publisher's observation/)).toBeInTheDocument();
    expect(screen.queryByText(/latest curve only/)).toBeNull();
    expect(screen.queryByText(/not_in_range/)).toBeNull();
  });
});
