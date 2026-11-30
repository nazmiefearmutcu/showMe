/**
 * ECBS pane: the labelled ECB series and the FLOW/KEY box drive the request; policy-rate
 * moves are listed in basis points; a key matching several series offers its candidates;
 * the meeting-probability pairing says ECB curves are unavailable and links to WIRP only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";

interface MockFnState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: unknown; sources?: string[]; warnings?: string[]; fetched_at?: string };
  error?: Error | null;
}

const mockFn: MockFnState = { state: "idle", data: undefined, error: null };
let lastFnArgs: Record<string, unknown> | undefined;

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: Record<string, unknown>) => {
    lastFnArgs = args;
    return {
      state: mockFn.state,
      data: mockFn.data,
      error: mockFn.error ?? null,
      refetch: vi.fn(),
    };
  },
}));

vi.mock("@/lib/palette-actions", () => ({
  openFunctionTarget: vi.fn(),
}));

import { openFunctionTarget } from "@/lib/palette-actions";
import { ECBS } from "./ECBS";

const OK_PAYLOAD = {
  status: "ok",
  data_state: "ok",
  reason: null,
  preset: "ecb-dfr",
  series_id: "FM/B.U2.EUR.4F.KR.DFR.LEV",
  flow: "FM",
  sdmx_key: "B.U2.EUR.4F.KR.DFR.LEV",
  label: "ECB deposit facility rate",
  unit: "%",
  series: {
    title: "ECB deposit facility rate",
    unit: "%",
    observations: [
      { date: "2025-06-10", value: 2.25 },
      { date: "2025-06-11", value: 2.0 },
      { date: "2025-06-12", value: null },
      { date: "2025-06-13", value: 2.0 },
    ],
  },
  cards: [
    { key: "latest", label: "Latest", value: 2.0, unit: "%", as_of: "2025-06-13" },
    {
      key: "change",
      label: "Change vs previous",
      value: -0.25,
      unit: "%",
      as_of: "2025-06-11",
    },
    { key: "yoy", label: "Change vs year earlier", value: null, unit: "%", as_of: null },
  ],
  rate_changes: [{ date: "2025-06-11", from: 2.25, to: 2.0, change_bp: -25 }],
  rate_changes_note:
    "Policy-rate moves in basis points, read from the full history; gaps are not moves.",
  wirp_pairing: {
    available: false,
    note: "ECB meeting-probability curves are not in any keyless source showMe reads. WIRP covers the Federal Reserve only.",
  },
  candidates: [],
  as_of: "2025-06-13",
  source: "ECB Data Portal (SDMX)",
  source_mode: "live",
  dropped_rows: 0,
  next_actions: [],
};

beforeEach(() => {
  window.localStorage.clear();
  mockFn.state = "ok";
  mockFn.data = {
    data: OK_PAYLOAD,
    sources: [OK_PAYLOAD.source],
    fetched_at: "2025-06-14T08:00:00Z",
  };
  mockFn.error = null;
  lastFnArgs = undefined;
  vi.mocked(openFunctionTarget).mockClear();
});

afterEach(() => cleanup());

describe("ECBS pane", () => {
  it("shows the SDMX key and the rate-change move in basis points", () => {
    render(<ECBS code="ECBS" />);
    expect(screen.getByText(/SDMX FM\/B\.U2\.EUR\.4F\.KR\.DFR\.LEV/)).toBeTruthy();
    const table = screen.getByTestId("ecbs-rate-changes");
    expect(within(table).getByText("2025-06-11")).toBeTruthy();
    expect(within(table).getByText("-25 bp")).toBeTruthy();
  });

  it("states that ECB meeting probabilities are not available and links only to WIRP", () => {
    render(<ECBS code="ECBS" />);
    expect(screen.getByTestId("ecbs-wirp-note").textContent).toContain(
      "WIRP covers the Federal Reserve only",
    );
    fireEvent.click(screen.getByTestId("ecbs-wirp-link"));
    expect(openFunctionTarget).toHaveBeenCalledWith("WIRP");
  });

  it("sends the chosen labelled preset and range to the function", () => {
    render(<ECBS code="ECBS" />);
    expect(lastFnArgs?.params).toEqual({ preset: "ecb-dfr", date_range: "10Y" });
    fireEvent.click(screen.getByText("Refi rate"));
    expect(lastFnArgs?.params).toEqual({ preset: "ecb-mro", date_range: "10Y" });
  });

  it("requests a typed FLOW/KEY series when the custom box is used", () => {
    render(<ECBS code="ECBS" />);
    const input = screen.getByLabelText("FLOW/KEY") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "  FM/B.U2.EUR.4F.KR.MRR_FR.LEV " } });
    fireEvent.submit(screen.getByRole("form", { name: /any ecb series/i }));
    expect(lastFnArgs?.params).toEqual({
      series_id: "FM/B.U2.EUR.4F.KR.MRR_FR.LEV",
      date_range: "10Y",
    });
  });

  it("offers the candidate keys when a key matches several series", () => {
    mockFn.data = {
      data: {
        ...OK_PAYLOAD,
        status: "input_error",
        data_state: "input_error",
        reason: "the SDMX key matches 2 series",
        series: null,
        cards: [],
        rate_changes: [],
        candidates: ["B.U2.EUR.4F.KR.DFR.LEV", "B.U2.EUR.4F.KR.MRR_FR.LEV"],
      },
    };
    render(<ECBS code="ECBS" />);
    fireEvent.click(screen.getByRole("button", { name: "B.U2.EUR.4F.KR.MRR_FR.LEV" }));
    expect(lastFnArgs?.params).toEqual({
      series_id: "FM/B.U2.EUR.4F.KR.MRR_FR.LEV",
      date_range: "10Y",
    });
  });

  it("shows a named state and no numbers when the ECB does not answer", () => {
    mockFn.data = {
      data: {
        ...OK_PAYLOAD,
        status: "provider_unavailable",
        data_state: "provider_unavailable",
        reason: "ECB unreachable",
        series: null,
        cards: [],
        rate_changes: [],
        candidates: [],
      },
    };
    render(<ECBS code="ECBS" />);
    expect(screen.getByText("No ECB values: provider_unavailable")).toBeTruthy();
    expect(screen.queryByTestId("ecbs-rate-changes")).toBeNull();
  });

  it("shows a function error when the call fails and nothing was stored", () => {
    mockFn.state = "error";
    mockFn.data = undefined;
    mockFn.error = new Error("sidecar offline");
    render(<ECBS code="ECBS" />);
    expect(screen.getByText("Function error")).toBeTruthy();
  });
});

describe("ECBS change units", () => {
  it("shows a change in a non-policy % series in percentage points, never basis points", () => {
    mockFn.data = {
      data: {
        ...OK_PAYLOAD,
        preset: "ecb-unemployment",
        label: "Euro area unemployment rate",
        rate_changes: [],
        rate_changes_note: null,
        cards: [
          { key: "latest", label: "Latest", value: 6.4, unit: "%", as_of: "2025-06-13" },
          { key: "change", label: "Change vs previous", value: 0.1, unit: "%", as_of: "2025-05-01" },
          { key: "yoy", label: "Change vs year earlier", value: -0.3, unit: "%", as_of: "2024-06-01" },
        ],
      },
      sources: [OK_PAYLOAD.source],
    };
    render(<ECBS code="ECBS" />);
    expect(screen.getByText("+0.10 pp")).toBeTruthy();
    expect(screen.getByText("-0.30 pp")).toBeTruthy();
    expect(screen.queryByText(/bp$/)).toBeNull();
  });

  it("shows a policy-rate change in basis points", () => {
    render(<ECBS code="ECBS" />);
    expect(screen.getAllByText("-25 bp").length).toBeGreaterThan(0);
  });
});

describe("ECBS policy-rate step line", () => {
  it("says the level in force at the window start is carried, and draws the rate as a step", () => {
    mockFn.data = {
      data: { ...OK_PAYLOAD, chart_kind: "step", level_carried_from: "2025-06-11" },
      sources: [OK_PAYLOAD.source],
    };
    render(<ECBS code="ECBS" />);
    expect(screen.getAllByText(/carried from 2025-06-11/).length).toBeGreaterThan(0);
  });
});
