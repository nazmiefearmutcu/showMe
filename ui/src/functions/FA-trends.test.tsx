/**
 * FA trends — one chart per statement family, a 3 / 5 year window, gaps named
 * instead of drawn as zeros. BarChart is stubbed so the test asserts the props
 * the pane hands to the viz kit (categories, series, gap notes), not canvas paint.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { BarChartProps } from "@/viz";
import { FATrends } from "./FA-trends";
import type { FATrendRows } from "./fa-model";

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return {
    ...actual,
    BarChart: (props: BarChartProps) => (
      <div data-testid={props.testId} data-categories={props.categories.length}>
        <span>{props.title as string}</span>
        <span data-testid="series-ids">{props.series.map((s) => s.id).join(",")}</span>
        <span data-testid="chart-note">{props.note as string | undefined}</span>
      </div>
    ),
  };
});

const trends: FATrendRows = {
  periods: ["2021-12-31", "2022-12-31", "2023-12-31", "2024-12-31", "2025-12-31"],
  rows: {
    revenue: [1, 2, 3, 4, 5],
    net_income: [null, null, null, 2, 3],
    gross_margin: [0.4, 0.41, 0.42, 0.43, 0.44],
    operating_margin: [0.1, 0.1, 0.1, 0.1, 0.1],
    net_margin: [null, null, null, null, null],
    total_assets: [10, 11, 12, 13, 14],
    total_liabilities: [5, 5, 5, 5, 5],
    total_equity: [5, 6, 7, 8, 9],
    cfo: [1, 1, 1, 1, 1],
    cfi: [-1, -1, -1, -1, -1],
    cff: [0, 0, 0, 0, 0],
    free_cash_flow: [0.5, 0.5, 0.5, 0.5, 0.5],
    return_on_equity: [0.1, 0.1, 0.1, 0.1, 0.1],
    return_on_assets: [0.05, 0.05, 0.05, 0.05, 0.05],
  },
  not_reported: ["net_margin"],
};

afterEach(() => {
  cleanup();
});

describe("FA trends", () => {
  it("renders the five statement charts", () => {
    render(
      <FATrends trends={trends} source="SEC EDGAR" asOf="2025-12-31" currency="USD" />,
    );
    for (const id of ["revenue-income", "margins", "balance", "cash-flow", "returns"]) {
      expect(screen.getByTestId(`fa-trend-${id}`)).toBeInTheDocument();
    }
  });

  it("defaults to five periods and switches to three", () => {
    render(<FATrends trends={trends} source={null} asOf={null} currency="USD" />);
    expect(screen.getByTestId("fa-trend-revenue-income")).toHaveAttribute(
      "data-categories",
      "5",
    );
    fireEvent.click(screen.getByRole("radio", { name: "3 years" }));
    expect(screen.getByTestId("fa-trend-revenue-income")).toHaveAttribute(
      "data-categories",
      "3",
    );
  });

  it("names a series with no reported point instead of charting zeros", () => {
    render(<FATrends trends={trends} source={null} asOf={null} currency="USD" />);
    const note = screen
      .getByTestId("fa-trend-margins")
      .querySelector('[data-testid="chart-note"]');
    expect(note?.textContent).toContain("Net margin");
  });

  it("puts margin lines on their own chart with no bar series", () => {
    render(<FATrends trends={trends} source={null} asOf={null} currency="USD" />);
    expect(
      screen.getByTestId("fa-trend-margins").querySelector('[data-testid="series-ids"]')
        ?.textContent,
    ).toBe("gross_margin,operating_margin,net_margin");
  });

  it("shows an empty state when no periods were returned", () => {
    render(<FATrends trends={undefined} source={null} asOf={null} currency="USD" />);
    expect(screen.getByText("No trend periods")).toBeInTheDocument();
  });
});
