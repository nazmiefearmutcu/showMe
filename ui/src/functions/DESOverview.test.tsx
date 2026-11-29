/**
 * DESOverview — the company overview panels on DES.
 *
 * Contract pinned here:
 *  1. only the panels the payload carries get a tab;
 *  2. a key-stat cell the provider did not return is not rendered (no dash rows);
 *  3. every verdict shows its inputs, the rules it tested with their thresholds,
 *     and "Not enough data" when its inputs are missing;
 *  4. short interest without provider fields says so explicitly;
 *  5. filing links are only http(s) and every panel names its source and as-of.
 */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DESOverview,
  formatOverviewValue,
  overviewTabs,
  type DESOverviewPayload,
} from "./DESOverview";

vi.mock("@/viz", () => ({
  Donut: (props: { slices: { id: string }[] }) => (
    <div
      data-testid="ownership-donut"
      data-slices={props.slices.map((s) => s.id).join(",")}
    />
  ),
}));

afterEach(() => cleanup());

const AS_OF = "2026-11-29T10:00:00+00:00";

const FULL: DESOverviewPayload = {
  key_stats: {
    source: "yfinance",
    as_of: AS_OF,
    groups: [
      {
        id: "valuation",
        label: "Valuation",
        items: [
          { key: "trailingPE", label: "P/E (TTM)", value: 28.5, unit: "x" },
          { key: "forwardPE", label: "Forward P/E", value: 24.1, unit: "x" },
        ],
      },
      {
        id: "profitability",
        label: "Profitability",
        items: [{ key: "profitMargins", label: "Net margin", value: 0.25, unit: "pct" }],
      },
    ],
  },
  short_interest: {
    status: "ok",
    source: "yfinance",
    as_of: AS_OF,
    settlement_date: "2026-11-15",
    short_percent_of_float: 0.082,
    shares_short: 12_000_000,
    days_to_cover: 3.4,
    days_to_cover_basis: "provider",
  },
  ownership: {
    source: "yfinance",
    as_of: AS_OF,
    insiders_pct: 0.05,
    institutions_pct: 0.6,
    other_pct: 0.35,
  },
  verdicts: [
    {
      dimension: "growth",
      label: "Growth",
      verdict: "STRONG",
      tone: "positive",
      reason: "Revenue and earnings are both growing fast.",
      inputs: [
        { key: "revenueGrowth", label: "Revenue growth (YoY)", value: 0.2, unit: "pct" },
        { key: "earningsGrowth", label: "Earnings growth (YoY)", value: 0.3, unit: "pct" },
      ],
      missing_inputs: [],
      rules: [
        {
          rule: "Revenue and earnings growth both at or above threshold",
          threshold: "each >= 15%",
          matched: true,
        },
        {
          rule: "Every available growth input is negative",
          threshold: "each < 0%",
          matched: false,
        },
      ],
    },
    {
      dimension: "valuation",
      label: "Valuation",
      verdict: null,
      tone: "neutral",
      reason: "Not enough data: the provider did not return the inputs this rule needs.",
      inputs: [{ key: "trailingPE", label: "P/E (TTM)", value: null, unit: "x" }],
      missing_inputs: ["trailingPE"],
      rules: [],
    },
  ],
  sector_metrics: {
    kind: "software",
    label: "Software KPIs",
    source: "yfinance",
    as_of: AS_OF,
    metrics: [
      {
        key: "rule_of_40",
        label: "Rule of 40 (revenue growth + EBITDA margin)",
        value: 0.45,
        unit: "pct",
        basis: "computed",
        inputs: [
          { key: "revenueGrowth", label: "Revenue growth", value: 0.25, unit: "pct" },
        ],
        threshold: ">= 40%",
        passes: true,
      },
    ],
  },
  filings: {
    status: "ok",
    source: "sec_edgar",
    as_of: AS_OF,
    groups: [
      {
        id: "annual",
        label: "Annual reports",
        rows: [
          {
            form: "10-K",
            filed: "2026-02-10",
            period_end: "2025-12-31",
            url: "https://www.sec.gov/Archives/edgar/data/320193/000032019326000010/",
          },
          {
            form: "10-K/A",
            filed: "2026-03-01",
            period_end: "2025-12-31",
            url: "javascript:alert(1)",
          },
        ],
      },
    ],
  },
};

describe("formatOverviewValue", () => {
  it("formats each unit", () => {
    expect(formatOverviewValue(28.5, "x")).toBe("28.5x");
    expect(formatOverviewValue(0.25, "pct")).toBe("25.0%");
    expect(formatOverviewValue(3.4, "days")).toBe("3.4 days");
    expect(formatOverviewValue(1_500_000, "count")).toBe("1.5M");
    expect(formatOverviewValue(2_000_000_000, "ccy", "USD")).toBe("$2B");
    expect(formatOverviewValue("2026-02-10", "date")).toBe("2026-02-10");
  });
});

describe("overviewTabs", () => {
  it("offers a tab only for panels the payload carries", () => {
    expect(overviewTabs(FULL).map((t) => t.id)).toEqual([
      "overview",
      "verdicts",
      "holders",
      "sector",
      "filings",
    ]);
    expect(overviewTabs({ verdicts: [] })).toEqual([]);
    expect(overviewTabs({ filings: { status: "empty" } }).map((t) => t.id)).toEqual([
      "filings",
    ]);
  });
});

describe("DESOverview", () => {
  it("renders nothing when the payload carries no overview blocks", () => {
    const { container } = render(<DESOverview overview={{}} />);
    expect(container.innerHTML).toBe("");
  });

  it("shows key stats, omitting fields the provider did not return", () => {
    render(
      <DESOverview overview={FULL} currency="USD" last={150} low52={100} high52={200} />,
    );
    const overview = screen.getByTestId("des-overview");
    expect(within(overview).getByText("P/E (TTM)")).toBeTruthy();
    expect(within(overview).getByText("28.5x")).toBeTruthy();
    expect(within(overview).getByText("25.0%")).toBeTruthy();
    expect(within(overview).queryByText("Price / book")).toBeNull();
    expect(overview.textContent).not.toContain("—");
    expect(within(overview).getByText(/Source: yfinance/)).toBeTruthy();
    expect(within(overview).getByText(/as of 2026-11-29/)).toBeTruthy();
  });

  it("shows the 52-week position meter only when low, high and last are valid", () => {
    const { unmount } = render(
      <DESOverview overview={FULL} last={150} low52={100} high52={200} />,
    );
    const meter = screen.getByRole("meter");
    expect(meter.getAttribute("aria-valuenow")).toBe("50");
    unmount();
    render(<DESOverview overview={FULL} last={150} low52={200} high52={200} />);
    expect(screen.queryByRole("meter")).toBeNull();
  });

  it("gives each verdict its inputs, rules and thresholds, and says when data is missing", () => {
    render(<DESOverview overview={FULL} />);
    fireEvent.click(screen.getByRole("tab", { name: "Verdicts" }));
    const growth = screen.getByTestId("verdict-growth");
    expect(within(growth).getByText("STRONG")).toBeTruthy();
    expect(within(growth).getByText("Revenue growth (YoY)")).toBeTruthy();
    expect(within(growth).getByText("20.0%")).toBeTruthy();
    expect(within(growth).getByText(/each >= 15%/)).toBeTruthy();
    expect(within(growth).getByText("Applied")).toBeTruthy();
    expect(within(growth).getByText("Not met")).toBeTruthy();

    const valuation = screen.getByTestId("verdict-valuation");
    expect(within(valuation).getByText("Not enough data")).toBeTruthy();
    expect(within(valuation).getByText("not reported")).toBeTruthy();
  });

  it("names the short-interest settlement date and the ownership split", () => {
    render(<DESOverview overview={FULL} />);
    fireEvent.click(screen.getByRole("tab", { name: "Ownership and short" }));
    expect(screen.getByTestId("ownership-donut").getAttribute("data-slices")).toBe(
      "insiders,institutions,other",
    );
    expect(screen.getByText("8.2%")).toBeTruthy();
    expect(screen.getByText(/Settlement date 2026-11-15/)).toBeTruthy();
    expect(screen.getByText("3.4 days")).toBeTruthy();
  });

  it("states that short interest is unavailable when the provider has no fields", () => {
    render(
      <DESOverview
        overview={{
          short_interest: {
            status: "unavailable",
            reason:
              "The market-data provider did not return short-interest fields for this ticker.",
          },
        }}
      />,
    );
    expect(screen.getByText("Short interest unavailable")).toBeTruthy();
    expect(screen.getByText(/did not return short-interest fields/)).toBeTruthy();
  });

  it("only links filings to http(s) index pages", () => {
    render(<DESOverview overview={FULL} />);
    fireEvent.click(screen.getByRole("tab", { name: "Filings" }));
    const links = screen.getAllByRole("link");
    expect(links).toHaveLength(1);
    expect(links[0].getAttribute("href")).toBe(
      "https://www.sec.gov/Archives/edgar/data/320193/000032019326000010/",
    );
    expect(screen.getByText("10-K/A")).toBeTruthy();
  });

  it("shows the sector KPI card with its inputs and the 40 threshold", () => {
    render(<DESOverview overview={FULL} />);
    fireEvent.click(screen.getByRole("tab", { name: "Software KPIs" }));
    expect(screen.getByText("Meets 40")).toBeTruthy();
    expect(screen.getByText(/threshold >= 40%/)).toBeTruthy();
  });

  it("states the filings state when SEC EDGAR could not answer", () => {
    render(
      <DESOverview
        overview={{
          filings: { status: "unavailable", reason: "SEC EDGAR did not answer: timeout" },
        }}
      />,
    );
    expect(screen.getByText("Filings unavailable")).toBeTruthy();
    expect(screen.getByText(/did not answer: timeout/)).toBeTruthy();
  });
});

describe("DESOverview short interest sources", () => {
  const FINRA_BLOCK = {
    status: "ok" as const,
    source: "FINRA consolidated short interest",
    source_url: "https://cdn.finra.org/equity/otcmarket/biweekly/shrt20261113.csv",
    as_of: AS_OF,
    settlement_date: "2026-11-13",
    age_days: 17,
    is_stale: false,
    stale_after_days: 45,
    short_percent_of_float: 0.25,
    shares_short: 10_000_000,
    shares_short_prior_month: 9_000_000,
    days_to_cover: 2.5,
    days_to_cover_basis: "FINRA published days to cover",
  };

  it("shows the FINRA source and settlement date beside short percent and days to cover", () => {
    render(
      <DESOverview
        overview={{ short_interest: FINRA_BLOCK } as unknown as DESOverviewPayload}
      />,
    );
    fireEvent.click(screen.getByRole("tab", { name: "Ownership and short" }));
    const section = screen.getByRole("region", { name: "Short interest" });
    expect(within(section).getByText(/25\.0%|25%/)).toBeTruthy();
    const matches = within(section).getAllByText(/FINRA consolidated short interest · settlement 2026-11-13/);
    expect(matches.length).toBeGreaterThanOrEqual(2);
    expect(within(section).getByRole("link", { name: "Source file" }).getAttribute("href")).toBe(
      FINRA_BLOCK.source_url,
    );
    expect(within(section).queryByText("Stale")).toBeNull();
  });

  it("flags a stale settlement date and still shows the date", () => {
    render(
      <DESOverview
        overview={
          {
            short_interest: { ...FINRA_BLOCK, age_days: 200, is_stale: true },
          } as unknown as DESOverviewPayload
        }
      />,
    );
    fireEvent.click(screen.getByRole("tab", { name: "Ownership and short" }));
    expect(screen.getByText("Stale")).toBeTruthy();
    expect(screen.getByText(/Settlement date is 200 days old/)).toBeTruthy();
    expect(screen.getByText(/Settlement date 2026-11-13/)).toBeTruthy();
  });

  it("says when the value is the provider fallback and why FINRA was not used", () => {
    render(
      <DESOverview
        overview={
          {
            short_interest: {
              status: "ok",
              source: "yfinance (fallback)",
              as_of: AS_OF,
              settlement_date: "2026-11-15",
              short_percent_of_float: 0.082,
              primary_source: {
                source: "FINRA consolidated short interest",
                status: "not_listed",
                reason: "ZZZ is not listed in the FINRA file for settlement date 2026-11-13.",
              },
            },
          } as unknown as DESOverviewPayload
        }
      />,
    );
    fireEvent.click(screen.getByRole("tab", { name: "Ownership and short" }));
    expect(screen.getByText(/FINRA: ZZZ is not listed/)).toBeTruthy();
  });
});
