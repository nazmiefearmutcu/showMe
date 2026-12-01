/**
 * TPCL calculator modes — each mode sends only its own inputs, names a non-numeric field, and shows
 * its headline numbers with an em dash for values the server could not compute (never zero).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { TPCLPane, buildTpclParams } from "./TPCL";
import type { TpclPayload } from "./TPCL";

const mock: { data?: { data?: TpclPayload } | undefined; state: "ok" | "idle" } = {
  data: undefined,
  state: "idle",
};
let lastParams: Record<string, unknown> | undefined;

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params?: Record<string, unknown> }) => {
    lastParams = args.params;
    return { state: mock.state, data: mock.data, error: undefined, refetch: vi.fn() };
  },
}));

afterEach(() => {
  cleanup();
  mock.data = undefined;
  mock.state = "idle";
  lastParams = undefined;
});

describe("buildTpclParams by mode", () => {
  it("sends only the fields the viner mode reads, with the mode name", () => {
    expect(
      buildTpclParams({
        mode: "viner",
        nonmember: "1000",
        costRatio: "1.1",
        tariff: "20",
        creation: "",
        premium: "",
        importValue: "999",
      }),
    ).toEqual({
      mode: "viner",
      nonmember_imports_usd: 1000,
      cost_ratio: 1.1,
      tariff_pct: 20,
    });
  });

  it("omits the mode for the tariff default so the request stays unchanged", () => {
    expect(buildTpclParams({ mode: "tariff", importValue: "1", tariff: "2" })).toEqual({
      import_value_usd: 1,
      tariff_pct: 2,
    });
  });
});

describe("TPCLPane modes", () => {
  it("switches to trade to GDP and shows only its two inputs", () => {
    render(<TPCLPane code="TPCL" />);
    fireEvent.click(screen.getByRole("button", { name: "Trade to GDP" }));
    expect(screen.getByLabelText(/GDP/)).toBeTruthy();
    expect(screen.queryByLabelText("Tariff (%)")).toBeNull();
  });

  it("sends the trade to GDP inputs and the mode name when calculated", () => {
    render(<TPCLPane code="TPCL" />);
    fireEvent.click(screen.getByRole("button", { name: "Trade to GDP" }));
    fireEvent.change(screen.getByLabelText("Exports plus imports (USD)"), {
      target: { value: "500" },
    });
    fireEvent.change(screen.getByLabelText("GDP (USD, same year)"), {
      target: { value: "2000" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Calculate" }));
    expect(lastParams).toEqual({ mode: "trade_gdp", trade_usd: 500, gdp_usd: 2000 });
  });

  it("names a non-numeric field of the chosen mode before any request", () => {
    render(<TPCLPane code="TPCL" />);
    fireEvent.click(screen.getByRole("button", { name: "Quota" }));
    fireEvent.change(screen.getByLabelText("Import cut from quota (%)"), {
      target: { value: "abc" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Calculate" }));
    expect(screen.getByRole("alert").textContent).toMatch(
      /Import cut from quota must be a number/,
    );
  });

  it("shows trade to GDP as a percent and the formula for an ok payload", () => {
    mock.state = "ok";
    mock.data = {
      data: {
        status: "ok",
        mode: "trade_gdp",
        trade_to_gdp_pct: 25,
        formulas: ["Trade openness: trade-to-GDP = T / Y * 100"],
        inputs: [{ key: "trade_usd", value: 500, source: "user" }],
      },
    };
    render(<TPCLPane code="TPCL" />);
    fireEvent.click(screen.getByRole("button", { name: "Trade to GDP" }));
    const results = screen.getByLabelText("Calculator results");
    expect(results.textContent).toContain("Trade to GDP");
    expect(results.textContent).toContain("25%");
    expect(screen.getByText(/T \/ Y \* 100/)).toBeTruthy();
  });

  it("shows an em dash, not zero, for a viner value the server left null", () => {
    mock.state = "ok";
    mock.data = {
      data: {
        status: "ok",
        mode: "viner",
        switch_to_member: true,
        diversion_cost_usd: 100,
        resource_saving_usd: 0,
        tariff_revenue_change_usd: -200,
        trade_creation_gain_usd: null,
        net_welfare_usd: null,
      },
    };
    render(<TPCLPane code="TPCL" />);
    fireEvent.click(screen.getByRole("button", { name: "Viner" }));
    const results = screen.getByLabelText("Calculator results");
    expect(results.textContent).toContain("Trade creation gain");
    expect(results.textContent).toMatch(/Trade creation gain\s*—/);
    expect(results.textContent).toContain("Yes");
  });

  it("hides a result from another calculator after the mode changes", () => {
    mock.state = "ok";
    mock.data = {
      data: {
        status: "ok",
        mode: "viner",
        switch_to_member: false,
        diversion_cost_usd: 0,
        resource_saving_usd: 0,
        tariff_revenue_change_usd: 0,
        trade_creation_gain_usd: 0,
        net_welfare_usd: 0,
      },
    };
    render(<TPCLPane code="TPCL" />);
    expect(screen.queryByLabelText("Calculator results")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Viner" }));
    expect(screen.getByLabelText("Calculator results")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Quota" }));
    expect(screen.queryByLabelText("Calculator results")).toBeNull();
    expect(screen.queryByLabelText("Inputs")).toBeNull();
  });

  it("shows a missing optional input as not set, with no crash", () => {
    mock.state = "ok";
    mock.data = {
      data: {
        status: "ok",
        mode: "viner",
        switch_to_member: true,
        trade_creation_gain_usd: null,
        net_welfare_usd: null,
        inputs: [
          { key: "domestic_premium_pct", value: null, source: "missing" },
          { key: "tariff_pct", value: 20, source: "user" },
        ],
      },
    };
    render(<TPCLPane code="TPCL" />);
    fireEvent.click(screen.getByRole("button", { name: "Viner" }));
    const table = screen.getByLabelText("Inputs");
    expect(table.textContent).toContain("domestic_premium_pct");
    expect(table.textContent).toContain("not set");
    expect(table.textContent).toContain("20");
  });
});

describe("TPCL trade to GDP from the World Bank", () => {
  it("sends the country as an upper-case ISO3 code and omits it when blank", () => {
    expect(buildTpclParams({ mode: "trade_gdp", country: " usa ", trade: "", gdp: "" })).toEqual({
      mode: "trade_gdp",
      country: "USA",
    });
    expect(buildTpclParams({ mode: "trade_gdp", country: "  ", trade: "5" })).toEqual({
      mode: "trade_gdp",
      trade_usd: 5,
    });
  });

  it("labels the action as a fetch once a country is typed, and sends it", () => {
    render(<TPCLPane code="TPCL" />);
    fireEvent.click(screen.getByRole("button", { name: "Trade to GDP" }));
    fireEvent.change(screen.getByLabelText("Country ISO3"), { target: { value: "deu" } });
    fireEvent.click(screen.getByRole("button", { name: "Fetch trade share" }));
    expect(lastParams).toEqual({ mode: "trade_gdp", country: "DEU" });
  });

  it("shows a fetched value with its World Bank year and tags the input as data", () => {
    mock.state = "ok";
    mock.data = {
      data: {
        status: "ok",
        mode: "trade_gdp",
        trade_to_gdp_pct: 55.3,
        source: "data",
        year: 2023,
        reason: null,
        formulas: ["Trade openness: trade-to-GDP = (exports + imports) / GDP x 100"],
        inputs: [{ key: "trade_to_gdp_pct", value: 55.3, source: "data", year: 2023 }],
      },
    };
    render(<TPCLPane code="TPCL" />);
    fireEvent.click(screen.getByRole("button", { name: "Trade to GDP" }));
    expect(screen.getByLabelText("Calculator results").textContent).toContain("Trade to GDP, World Bank 2023");
    const inputs = screen.getByLabelText("Inputs");
    expect(inputs.textContent).toContain("World Bank, 2023");
    expect(screen.getByText(/NE\.TRD\.GNFS\.ZS, 2023/)).toBeTruthy();
  });

  it("names the failed fetch and keeps the typed value when the server falls back", () => {
    mock.state = "ok";
    mock.data = {
      data: {
        status: "ok",
        mode: "trade_gdp",
        trade_to_gdp_pct: 60,
        source: "user",
        year: null,
        reason: "World Bank did not answer (ReadTimeout).",
        inputs: [{ key: "trade_usd", value: 600, source: "user" }],
      },
    };
    render(<TPCLPane code="TPCL" />);
    fireEvent.click(screen.getByRole("button", { name: "Trade to GDP" }));
    expect(screen.getByRole("status").textContent).toContain("World Bank did not answer");
    expect(screen.getByLabelText("Calculator results").textContent).toContain("60%");
    expect(screen.getByLabelText("Calculator results").textContent).not.toContain("World Bank 2023");
  });
});
