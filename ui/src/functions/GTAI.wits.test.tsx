/**
 * GTAI pane — WITS source (keyless tariffs), the shared country picker, the product sector
 * filter and the GTA key-missing notice. useFunction is mocked; the request params are captured.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { GTAIPane, type GtaiPayload } from "./GTAI";

const mock: {
  data?: { data?: GtaiPayload } | undefined;
  state: "ok" | "idle";
  params?: Record<string, unknown>;
} = { data: undefined, state: "idle", params: undefined };

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params?: Record<string, unknown> }) => {
    mock.params = args.params;
    return { state: mock.state, data: mock.data, error: undefined, refetch: vi.fn() };
  },
}));

afterEach(() => {
  cleanup();
  mock.data = undefined;
  mock.state = "idle";
  mock.params = undefined;
  window.localStorage.clear();
});

const WITS_ROWS: GtaiPayload = {
  status: "ok",
  source: "wits",
  rows: [
    {
      date_announced: null,
      country: "USA",
      affected: "CHN",
      intervention_type: "MFN tariff (simple average, %)",
      sector: "85",
      status: "in force",
      source_url: null,
      tariff_pct: 16.2,
      year: 2023,
      id: "chn",
    },
    {
      date_announced: null,
      country: "USA",
      affected: "MEX",
      intervention_type: "MFN tariff (simple average, %)",
      sector: "85",
      status: "in force",
      source_url: null,
      tariff_pct: null,
      year: 2023,
      id: "mex",
    },
  ],
};

describe("GTAIPane WITS source", () => {
  it("switches to WITS, shows the reporter picker and a tariff table with a dash for a gap", () => {
    mock.state = "ok";
    mock.data = { data: WITS_ROWS };
    render(<GTAIPane code="GTAI" />);
    fireEvent.click(screen.getByRole("button", { name: "WITS" }));
    expect(screen.getByLabelText("Reporter")).toBeTruthy();
    expect(screen.getByRole("table", { name: "WITS partner tariffs" })).toBeTruthy();
    expect(screen.getByText("16.20%")).toBeTruthy();
    expect(screen.getByText("—", { selector: "span" })).toBeTruthy();
  });

  it("sends the picked reporter as ISO3 with the sector and source", () => {
    mock.state = "ok";
    mock.data = { data: WITS_ROWS };
    render(<GTAIPane code="GTAI" />);
    fireEvent.click(screen.getByRole("button", { name: "WITS" }));
    fireEvent.change(screen.getByLabelText("Reporter"), { target: { value: "DEU" } });
    fireEvent.change(screen.getByLabelText("Product sector"), { target: { value: "85" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(mock.params).toMatchObject({ source: "wits", country: "DEU", sector: "85" });
    expect(mock.params).not.toHaveProperty("days");
  });

  it("shows the WITS reason when the provider is unavailable and no rows", () => {
    mock.state = "ok";
    mock.data = {
      data: {
        status: "provider_unavailable",
        source: "wits",
        reason: "WITS HTTP 503",
        rows: [],
      },
    };
    render(<GTAIPane code="GTAI" />);
    fireEvent.click(screen.getByRole("button", { name: "WITS" }));
    expect(screen.getByRole("status").textContent).toContain("WITS HTTP 503");
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("shows an input error reason from the backend", () => {
    mock.state = "ok";
    mock.data = {
      data: {
        status: "input_error",
        source: "wits",
        reason: "WITS needs the reporter as an ISO3 code in the Country field.",
        rows: [],
      },
    };
    render(<GTAIPane code="GTAI" />);
    fireEvent.click(screen.getByRole("button", { name: "WITS" }));
    expect(screen.getByRole("status").textContent).toContain("ISO3");
  });
});

describe("GTAIPane GTA source", () => {
  it("sends the product sector filter with the GTA request", () => {
    mock.state = "ok";
    mock.data = { data: { status: "empty", rows: [] } };
    render(<GTAIPane code="GTAI" />);
    fireEvent.change(screen.getByLabelText("Product sector"), { target: { value: "85" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(mock.params).toMatchObject({ source: "gta", days: 90, sector: "85" });
    expect(mock.params).not.toHaveProperty("country");
  });

  it("keeps the GTA_API_KEY notice when the key is missing", () => {
    mock.state = "ok";
    mock.data = {
      data: {
        status: "key_missing",
        reason: "Set GTA_API_KEY to load interventions.",
        rows: [],
      },
    };
    render(<GTAIPane code="GTAI" />);
    expect(screen.getByRole("status").textContent).toContain("GTA_API_KEY");
  });
});
