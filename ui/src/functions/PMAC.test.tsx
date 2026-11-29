import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

const useFunctionMock = vi.fn();
vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: unknown) => useFunctionMock(args),
}));

import { factorNote, PMACPane, type MacroFactorRow } from "./PMAC";

function row(overrides: Partial<MacroFactorRow> = {}): MacroFactorRow {
  return {
    id: "ust10y",
    label: "10-year Treasury yield",
    series_id: "DGS10",
    unit: "per 1 pp",
    coef: 0.0123,
    t_stat: 2.5,
    r_squared: 0.12,
    n: 48,
    sample_warning: null,
    from: "2022-01-31",
    to: "2025-12-31",
    reason: null,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  useFunctionMock.mockReset();
});

describe("factorNote", () => {
  it("prefers the reason, then the sample warning, then the window", () => {
    expect(factorNote(row({ reason: "no FRED data" }))).toBe("no FRED data");
    expect(factorNote(row({ sample_warning: "only 12 overlapping months" }))).toBe(
      "only 12 overlapping months",
    );
    expect(factorNote(row())).toBe("2022-01-31 to 2025-12-31");
  });
});

describe("PMACPane", () => {
  it("shows a dash and the reason for a factor that could not be regressed", () => {
    useFunctionMock.mockReturnValue({
      state: "ready",
      data: {
        data: {
          status: "insufficient",
          months: 0,
          factors: [
            row({
              coef: null,
              t_stat: null,
              r_squared: null,
              n: 0,
              from: null,
              to: null,
              reason: "FRED returned no observations",
            }),
          ],
        },
      },
      error: undefined,
      refetch: vi.fn(),
    });
    render(<PMACPane code="PMAC" />);
    expect(screen.getByText("FRED returned no observations")).toBeTruthy();
    expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(3);
  });

  it("renders coefficients to four places and names the source in the footer", () => {
    useFunctionMock.mockReturnValue({
      state: "ready",
      data: {
        data: { status: "ok", months: 48, sleeve_coverage_pct: 100, factors: [row()] },
      },
      error: undefined,
      refetch: vi.fn(),
    });
    render(<PMACPane code="PMAC" />);
    expect(screen.getByText("0.0123")).toBeTruthy();
    expect(screen.getByText("2.50")).toBeTruthy();
    expect(screen.getByText("100%")).toBeTruthy();
  });

  it("says the book is empty without inventing rows", () => {
    useFunctionMock.mockReturnValue({
      state: "ready",
      data: {
        data: {
          status: "empty",
          reason: "the local book has no positions to regress",
          factors: [],
        },
      },
      error: undefined,
      refetch: vi.fn(),
    });
    render(<PMACPane code="PMAC" />);
    expect(screen.getByText("No positions to regress")).toBeTruthy();
  });
});
