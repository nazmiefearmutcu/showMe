/**
 * MNA deal scanner view (ScanResult).
 *
 * Pins: a stated term shows its value and quotes its sentence; a term the document
 * does not state reads "Not stated" and a document that was not opened reads
 * "Not read" (never a dash that could look like zero); the premium median is
 * "not computed" until the deal store holds a stated premium; the industry table
 * names its sample size; the terms-read count is shown.
 */
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ScanResult } from "./MNA-views";

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return { ...actual, BarChart: () => null };
});

afterEach(() => cleanup());

const AS_OF = "2026-11-30T00:00:00+00:00";

const PR_QUOTE = "Dayforce Stockholders to Receive US$70 Per Share in Cash, a 32% Premium";

function stored(status: string, value: unknown = null, quote: string | null = null) {
  return {
    status,
    value,
    quote,
    source_url: status === "parsed" ? "https://www.sec.gov/x.htm" : null,
    document: "EX-99.1",
  };
}

const notStatedFields = {
  target: stored("not_stated"),
  acquirer: stored("not_stated"),
  per_share_price: stored("not_stated"),
  unaffected_price: stored("not_stated"),
  premium: stored("not_stated"),
  consideration: stored("not_stated"),
  advisors: stored("not_stated"),
  breakup_fee: stored("not_stated"),
  expected_close: stored("not_stated"),
};

const PARSED_ROW = {
  company: "Dayforce, Inc.",
  form: "8-K",
  filing_date: "2025-08-21",
  file_type: "EX-99.1",
  accession: "0001193125-25-184632",
  document_url:
    "https://www.sec.gov/Archives/edgar/data/1725057/000119312525184632/d949165dex991.htm",
  fetch_status: "fetched",
  field_status: "parsed",
  fields: {
    ...notStatedFields,
    per_share_price: stored("parsed", 70, PR_QUOTE),
    premium: stored("parsed", 0.32, PR_QUOTE),
    consideration: stored(
      "parsed",
      { type: "cash", cash_pct: 1, stock_pct: 0 },
      "all-cash transaction",
    ),
    advisors: stored(
      "parsed",
      [{ name: "Evercore", advises: "Dayforce" }],
      "Evercore is serving as the exclusive financial advisor",
    ),
    expected_close: stored("parsed", "in early 2026", "expected to close in early 2026"),
  },
  items_in_snippet: ["Item 1.01"],
};

const UNREAD_ROW = {
  company: "Acme Corp",
  form: "8-K",
  filing_date: "2025-09-01",
  file_type: "8-K",
  accession: "0001-25-000002",
  fetch_status: "error: boom",
  field_status: "not_fetched",
  fields: null,
  items_in_snippet: [],
};

const NOT_STATED_ROW = {
  company: "Beta Inc",
  form: "8-K",
  filing_date: "2025-09-05",
  file_type: "EX-2.1",
  accession: "0001-25-000003",
  fetch_status: "fetched",
  field_status: "not_stated",
  fields: notStatedFields,
  items_in_snippet: [],
};

function scanData(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status: "ok",
    as_of: AS_OF,
    rows: [PARSED_ROW, NOT_STATED_ROW, UNREAD_ROW],
    total_hits: 3,
    count_by_form: { "8-K": 3 },
    terms: {
      fetch_requested: true,
      parsed_rows: 1,
      not_stated_rows: 1,
      not_fetched_rows: 1,
      scan_premium_median: 0.32,
    },
    premium_median: 0.32,
    premium_median_status: "median of 1 stated premiums in the deal store (1 deals)",
    consideration_mix: { cash: 1, stock: 0, mixed: 0, not_stated: 0 },
    industry_medians: [
      {
        industry: "Services-Prepackaged Software",
        deal_count: 1,
        premium_n: 1,
        premium_median: 0.32,
        consideration: { cash: 1, stock: 0, mixed: 0, not_stated: 0 },
      },
    ],
    store: { deal_count: 1, updated: AS_OF },
    ...over,
  };
}

describe("MNA deal scanner view", () => {
  it("shows a stated term with its value and the quoted sentence on hover", () => {
    render(<ScanResult data={scanData()} asOf={AS_OF} />);
    const price = screen.getByText("$70.00");
    expect(price.getAttribute("title")).toBe(PR_QUOTE);
    expect(screen.getAllByText("32.0%").length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText("All cash")).toBeTruthy();
    expect(screen.getByText("in early 2026")).toBeTruthy();
    expect(screen.getByText(/Evercore \(for Dayforce\)/)).toBeTruthy();
  });

  it("makes a stated term's quoted sentence reachable by keyboard focus", () => {
    render(<ScanResult data={scanData()} asOf={AS_OF} />);
    const price = screen.getByText("$70.00");
    expect(price.getAttribute("tabindex")).toBe("0");
    expect(price.getAttribute("aria-label")).toContain(PR_QUOTE);
    const notStated = document.querySelector('[data-field-status="not_stated"]');
    expect(notStated?.getAttribute("tabindex")).toBeNull();
  });

  it("marks a term the document does not state as Not stated, and an unopened document as Not read", () => {
    render(<ScanResult data={scanData()} asOf={AS_OF} />);
    const notStated = document.querySelectorAll('[data-field-status="not_stated"]');
    expect(notStated.length).toBeGreaterThan(0);
    expect(notStated[0].textContent).toBe("Not stated");
    const notRead = document.querySelectorAll('[data-field-status="not_fetched"]');
    expect(notRead.length).toBeGreaterThan(0);
    expect(notRead[0].textContent).toBe("Not read");
    expect(screen.getByText(/error: boom/)).toBeTruthy();
  });

  it("counts terms read against filings returned", () => {
    render(<ScanResult data={scanData()} asOf={AS_OF} />);
    expect(screen.getByText("1 of 3")).toBeTruthy();
    expect(screen.getByText("1 not stated · 1 not read")).toBeTruthy();
  });

  it("says the premium median is not computed while no stored deal states a premium", () => {
    render(
      <ScanResult
        data={scanData({
          premium_median: null,
          premium_median_status: "not_computed: no stored deal states a premium yet",
          terms: {
            fetch_requested: true,
            parsed_rows: 0,
            not_stated_rows: 3,
            not_fetched_rows: 0,
          },
          industry_medians: [],
        })}
        asOf={AS_OF}
      />,
    );
    expect(screen.getAllByText("not computed").length).toBeGreaterThan(0);
    expect(screen.queryByText("0.0%")).toBeNull();
  });

  it("shows the industry table with its sample size and the deal store count", () => {
    render(<ScanResult data={scanData()} asOf={AS_OF} />);
    const table = screen.getByRole("table", {
      name: "Premium and consideration by industry",
    });
    expect(within(table).getByText("Services-Prepackaged Software")).toBeTruthy();
    expect(within(table).getByText("32.0% (n=1)")).toBeTruthy();
    expect(screen.getByText("Deals in store")).toBeTruthy();
  });

  it("says when terms were not requested rather than implying they were read", () => {
    render(
      <ScanResult
        data={scanData({
          terms: {
            fetch_requested: false,
            parsed_rows: 0,
            not_stated_rows: 0,
            not_fetched_rows: 0,
          },
        })}
        asOf={AS_OF}
      />,
    );
    expect(screen.getByText("filing text not opened")).toBeTruthy();
  });
});

describe("MNA deal scanner premium regression", () => {
  const REG_OK = {
    status: "ok",
    target: "premium",
    regressors: ["multiple", "year"],
    rows_used: 10,
    rows_excluded: 0,
    required_rows: 8,
    r_squared: 0.912,
    coefficients: [
      { term: "intercept", estimate: 0.1, std_error: 0.02, t_stat: 5 },
      { term: "multiple", estimate: 0.015, std_error: 0.002, t_stat: 7.5 },
    ],
    method: "OLS with intercept, numpy.linalg.lstsq",
  };

  it("shows the regression fit over stored deals with its coefficients", () => {
    render(
      <ScanResult
        data={scanData({ regression: REG_OK, regression_basis: "OLS of stated premium on EV/EBITDA and year." })}
        asOf={AS_OF}
      />,
    );
    const block = screen.getByRole("region", { name: "Premium regression over stored deals" });
    expect(within(block).getByText("OLS fit")).toBeTruthy();
    expect(within(block).getByText("0.912")).toBeTruthy();
    expect(within(block).getByText("multiple")).toBeTruthy();
  });

  it("names the reason and shows no coefficients when there are too few complete deals", () => {
    render(
      <ScanResult
        data={scanData({
          regression: {
            status: "insufficient_data",
            rows_used: 3,
            rows_excluded: 4,
            required_rows: 8,
            coefficients: null,
            reason: "3 usable deal rows; at least 8 complete rows (premium, multiple and year) are needed for a fit.",
          },
        })}
        asOf={AS_OF}
      />,
    );
    const block = screen.getByRole("region", { name: "Premium regression over stored deals" });
    expect(within(block).getByText("Not fitted")).toBeTruthy();
    expect(within(block).getByText(/3 usable deal rows/)).toBeTruthy();
    expect(screen.queryByRole("table", { name: "Scanned-deal regression coefficients" })).toBeNull();
  });

  it("adds an EV / EBITDA column that shows a stated multiple or Not read", () => {
    render(
      <ScanResult
        data={scanData({
          rows: [{ ...PARSED_ROW, fields: { ...PARSED_ROW.fields, ev_multiple: { status: "parsed", value: 12.5, quote: "12.5x EBITDA" } } }],
        })}
        asOf={AS_OF}
      />,
    );
    expect(screen.getByText("12.5x EBITDA")).toBeTruthy();
  });
});
