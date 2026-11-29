/**
 * Sector KPIs panel: collapsed by default, routes by the sector the backend reports,
 * shows the KPI cards for that sector with their inputs, and states the not-applicable
 * and undetermined-sector cases instead of guessing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { SectorKpiDisclosure, SectorKpiPanel } from "./SectorKpis";

interface Answer {
  state: "idle" | "loading" | "ok" | "error";
  data?: { data?: unknown } | undefined;
}

let probe: Answer = { state: "ok", data: undefined };
const calls: { code: string; params?: Record<string, unknown> }[] = [];

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { code: string; params?: Record<string, unknown> }) => {
    calls.push({ code: args.code, params: args.params });
    const answer =
      args.params?.kpi === "rule_of_40" && Object.keys(args.params).length === 1
        ? probe
        : { state: "ok" as const, data: undefined };
    return {
      state: answer.state,
      data: answer.data,
      error: null,
      refetch: () => undefined,
    };
  },
}));

function sectorPayload(
  kind: string | null,
  sector = "Financial Services",
  industry = "Banks - Regional",
) {
  return {
    status: kind ? "not_applicable" : "sector_unknown",
    reason: kind
      ? "rule of 40 applies to software issuers"
      : "The sector could not be determined for AAPL. Pass sector or industry to classify it.",
    sector: {
      sector: kind ? sector : null,
      industry: kind ? industry : null,
      kind,
      kind_label: kind,
      source: kind ? "yfinance" : null,
    },
  };
}

beforeEach(() => {
  calls.length = 0;
  probe = { state: "ok", data: { data: sectorPayload("banks") } };
});

afterEach(() => {
  cleanup();
});

describe("Sector KPI disclosure", () => {
  it("is collapsed by default and makes no SECTOR call until it is opened", () => {
    render(<SectorKpiDisclosure symbol="JPM" />);
    const button = screen.getByRole("button", { name: "Sector KPIs" });
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(calls.filter((c) => c.code === "SECTOR")).toHaveLength(0);
    fireEvent.click(button);
    expect(
      screen
        .getByRole("button", { name: "Hide sector KPIs" })
        .getAttribute("aria-expanded"),
    ).toBe("true");
    expect(calls.some((c) => c.code === "SECTOR")).toBe(true);
  });
});

describe("SectorKpiPanel routing", () => {
  it("shows the bank KPIs for a bank, with their inputs, and no software KPI", () => {
    render(<SectorKpiPanel symbol="JPM" />);
    expect(screen.getByRole("article", { name: "Price / tangible book KPI" })).toBeTruthy();
    expect(screen.getByRole("article", { name: "Efficiency ratio KPI" })).toBeTruthy();
    expect(screen.queryByRole("article", { name: "Rule of 40 KPI" })).toBeNull();
    expect(
      screen.getByRole("textbox", { name: "Price / tangible book: Book equity" }),
    ).toBeTruthy();
    expect(screen.getByText(/Sector Financial Services · Banks - Regional/)).toBeTruthy();
  });

  it("states the as-of time of the sector read in the panel", () => {
    probe = {
      state: "ok",
      data: { data: { ...sectorPayload("banks"), as_of: "2026-11-30T10:00:00+00:00" } },
    };
    render(<SectorKpiPanel symbol="JPM" />);
    expect(screen.getByText(/as of 2026-11-30T10:00:00\+00:00/)).toBeTruthy();
  });

  it("shows the software KPIs for a software issuer", () => {
    probe = {
      state: "ok",
      data: { data: sectorPayload("software", "Technology", "Software - Infrastructure") },
    };
    render(<SectorKpiPanel symbol="MSFT" />);
    expect(screen.getByRole("article", { name: "Rule of 40 KPI" })).toBeTruthy();
    expect(screen.getByRole("article", { name: "LTV / CAC KPI" })).toBeTruthy();
    expect(screen.queryByRole("article", { name: "Price / tangible book KPI" })).toBeNull();
  });

  it("shows the biotech pipeline card with an asset table for a biotech", () => {
    probe = {
      state: "ok",
      data: { data: sectorPayload("biotech", "Healthcare", "Biotechnology") },
    };
    render(<SectorKpiPanel symbol="VRTX" />);
    const card = screen.getByRole("article", { name: "Risk-adjusted pipeline value KPI" });
    expect(
      within(card).getByRole("button", { name: "Add Pipeline assets row" }),
    ).toBeTruthy();
  });

  it("states that no sector is determined rather than picking one", () => {
    probe = { state: "ok", data: { data: sectorPayload(null) } };
    render(<SectorKpiPanel symbol="AAPL" />);
    expect(screen.getByText("Sector not determined")).toBeTruthy();
    expect(
      screen.getByText(/No sector KPI is shown rather than guessing a sector/),
    ).toBeTruthy();
    expect(screen.queryByRole("article")).toBeNull();
  });

  it("states that a sector without a KPI set has none yet", () => {
    probe = {
      state: "ok",
      data: { data: sectorPayload("reit", "Real Estate", "REIT - Equity") },
    };
    render(<SectorKpiPanel symbol="PLD" />);
    expect(screen.getByText("No sector KPI set yet")).toBeTruthy();
  });

  it("sends blank inputs as nothing, so the provider or the missing-input state applies", () => {
    render(<SectorKpiPanel symbol="JPM" />);
    const pbCall = calls
      .filter((c) => c.code === "SECTOR" && c.params?.kpi === "p_tbv")
      .pop();
    expect(pbCall?.params).toEqual({ kpi: "p_tbv" });
  });

  it("converts a typed percentage to a fraction for the software Rule of 40", () => {
    probe = {
      state: "ok",
      data: { data: sectorPayload("software", "Technology", "Software - Infrastructure") },
    };
    render(<SectorKpiPanel symbol="MSFT" />);
    fireEvent.change(
      screen.getByRole("textbox", { name: "Rule of 40: Revenue growth (%)" }),
      { target: { value: "22" } },
    );
    const last = calls
      .filter((c) => c.code === "SECTOR" && c.params?.kpi === "rule_of_40")
      .pop();
    expect(last?.params?.revenue_growth).toBeCloseTo(0.22);
  });
});
