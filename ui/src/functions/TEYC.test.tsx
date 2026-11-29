/**
 * TEYC pane: key-required state, country and curve views, gaps and CSV export.
 *
 * `useFunction` is mocked so each test drives one payload shape. The pane must
 * never draw a number when the key is missing, and a missing value is a dash.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { TEYCPane, teycNumber, teycPill, teycSigned, type TeycPayload } from "./TEYC";
import * as exportModule from "@/viz/export";

interface MockState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: TeycPayload };
  error?: Error | null;
  params?: Record<string, unknown>;
}

const mock: MockState = { state: "idle", data: undefined, error: null, params: undefined };
const refetchSpy = vi.fn();

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params?: Record<string, unknown> }) => {
    mock.params = args.params;
    return { state: mock.state, data: mock.data, error: mock.error, refetch: refetchSpy };
  },
}));

vi.mock("@/viz/export", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz/export")>();
  return {
    ...actual,
    downloadCsv: vi.fn(() => true),
    downloadCanvasPng: vi.fn(() => true),
  };
});

const COUNTRY_ROWS = [
  {
    te_country: "United States",
    te_indicator: "Inflation Rate",
    latest: 3.1,
    as_of: "2026-03-31",
    previous: 2.7,
    previous_as_of: "2026-01-31",
    change: 0.4,
  },
  {
    te_country: "United States",
    te_indicator: "GDP Growth Rate",
    latest: null,
    as_of: null,
    previous: null,
    previous_as_of: null,
    change: null,
  },
];

const CURVE = [
  {
    tenor: "3M",
    tenor_years: 0.25,
    te_country: "United States",
    te_indicator: "United States 3M",
    latest: 3.9,
    latest_as_of: "2026-11-28",
    previous: 3.92,
  },
  {
    tenor: "10Y",
    tenor_years: 10,
    te_country: "United States",
    te_indicator: "United States 10Y",
    latest: 4.2,
    latest_as_of: "2026-11-28",
    previous: 4.25,
  },
];

function setState(next: Partial<MockState>) {
  Object.assign(mock, { state: "ok", data: undefined, error: null }, next);
}

describe("TEYC pane", () => {
  beforeEach(() => {
    window.localStorage.clear();
    mock.params = undefined;
    refetchSpy.mockReset();
    vi.mocked(exportModule.downloadCsv).mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it("shows the key-required state and draws no numbers when the key is unset", () => {
    setState({
      data: {
        data: {
          status: "not_configured",
          data_state: "key_required",
          reason: "Trading Economics needs an API key in TRADINGECONOMICS_API_KEY.",
          key_env: "TRADINGECONOMICS_API_KEY",
          rows: [],
          curve: [],
          next_actions: ["Set TRADINGECONOMICS_API_KEY"],
        },
      },
    });
    render(<TEYCPane code="TEYC" />);
    expect(screen.getByText("Trading Economics key required")).toBeTruthy();
    expect(
      screen.getByText(/Set TRADINGECONOMICS_API_KEY to a Trading Economics account key/),
    ).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByText("key required")).toBeTruthy();
  });

  it("requests the country dataset with the country and shows TE names per row", () => {
    setState({
      data: {
        data: {
          status: "ok",
          dataset: "country",
          country: "united states",
          rows: COUNTRY_ROWS,
          curve: [],
          source: "Trading Economics API (key required)",
          as_of: "2026-03-31",
        },
      },
    });
    render(<TEYCPane code="TEYC" />);
    expect(mock.params).toMatchObject({ dataset: "country", country: "united states" });
    expect(screen.getAllByText("United States").length).toBeGreaterThan(0);
    expect(screen.getByText("Inflation Rate")).toBeTruthy();
    expect(screen.getByText("GDP Growth Rate")).toBeTruthy();
  });

  it("renders a missing country value as a dash, never zero", () => {
    setState({
      data: {
        data: {
          status: "ok",
          dataset: "country",
          country: "united states",
          rows: COUNTRY_ROWS,
          curve: [],
        },
      },
    });
    const { container } = render(<TEYCPane code="TEYC" />);
    const gdpRow = screen.getByText("GDP Growth Rate").closest("tr");
    expect(gdpRow).not.toBeNull();
    expect(gdpRow!.textContent).toContain("—");
    expect(gdpRow!.textContent).not.toMatch(/\b0\b/);
    expect(container.textContent).toContain("+0.4");
  });

  it("switches to the yield curve dataset and sends the country", () => {
    setState({
      data: {
        data: {
          status: "ok",
          dataset: "yield_curve",
          country: "united states",
          rows: [],
          curve: CURVE,
          as_of: "2026-11-28",
        },
      },
    });
    render(<TEYCPane code="TEYC" />);
    fireEvent.click(screen.getByRole("button", { name: "Yield curve" }));
    expect(mock.params).toMatchObject({ dataset: "yield_curve" });
    expect(screen.getByText(/Government yield curve, united states/)).toBeTruthy();
  });

  it("shows the curve as a table with bp change when the table view is chosen", () => {
    setState({
      data: {
        data: {
          status: "ok",
          dataset: "yield_curve",
          country: "united states",
          rows: [],
          curve: CURVE,
          as_of: "2026-11-28",
        },
      },
    });
    localStorage.setItem("showme.teyc.dataset", "yield_curve");
    render(<TEYCPane code="TEYC" />);
    fireEvent.click(screen.getByRole("tab", { name: "Table" }));
    expect(screen.getByRole("table", { name: /Yield curve points/ })).toBeTruthy();
    expect(screen.getByText("−2")).toBeTruthy();
    expect(screen.getByText("−5")).toBeTruthy();
  });

  it("exports the country table as CSV with provenance and gap-aware cells", () => {
    setState({
      data: {
        data: {
          status: "ok",
          dataset: "country",
          country: "united states",
          rows: COUNTRY_ROWS,
          curve: [],
          source: "Trading Economics API (key required)",
          as_of: "2026-03-31",
        },
      },
    });
    render(<TEYCPane code="TEYC" />);
    fireEvent.click(screen.getByRole("button", { name: "Export CSV" }));
    const call = vi.mocked(exportModule.downloadCsv).mock.calls[0];
    expect(call).toBeDefined();
    const [, header, rows, meta] = call!;
    expect(header).toEqual([
      "te_country",
      "te_indicator",
      "latest",
      "as_of",
      "previous",
      "previous_as_of",
      "change",
    ]);
    expect(rows[1]).toEqual(["United States", "GDP Growth Rate", "", "", "", "", ""]);
    expect(meta).toMatchObject({
      source: "Trading Economics API (key required)",
      asOf: "2026-03-31",
    });
  });

  it("asks for a country before a curve can be drawn", () => {
    setState({
      data: {
        data: {
          status: "input_error",
          reason: "The yield curve needs a country.",
          rows: [],
          curve: [],
        },
      },
    });
    localStorage.setItem("showme.teyc.dataset", "yield_curve");
    render(<TEYCPane code="TEYC" />);
    expect(screen.getByText("Choose a country")).toBeTruthy();
  });

  it("sends indicators only for the country dataset", () => {
    setState({
      data: { data: { status: "ok", dataset: "country", rows: COUNTRY_ROWS, curve: [] } },
    });
    render(<TEYCPane code="TEYC" />);
    fireEvent.change(screen.getByLabelText("Indicators"), {
      target: { value: "inflation rate" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(mock.params).toMatchObject({ indicator: "inflation rate" });
  });
});

describe("TEYC formatting helpers", () => {
  it("formats gaps as a dash and signs changes", () => {
    expect(teycNumber(null)).toBe("—");
    expect(teycNumber(Number.NaN)).toBe("—");
    expect(teycSigned(null)).toBe("—");
    expect(teycSigned(-0.25)).toBe("−0.25");
    expect(teycSigned(0.4)).toBe("+0.4");
  });

  it("maps the status onto the header pill", () => {
    expect(teycPill("not_configured", false)).toEqual({
      tone: "warn",
      text: "key required",
    });
    expect(teycPill("ok", true)).toEqual({ tone: "positive", text: "live" });
    expect(teycPill("provider_unavailable", false).text).toBe("provider unavailable");
  });
});
