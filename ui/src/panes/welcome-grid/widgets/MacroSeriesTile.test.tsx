import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useFunction } from "@/lib/useFunction";
import { MacroSeriesTile } from "./MacroSeriesTile";
import { widgetStorageKey } from "./widget-storage";

vi.mock("@/lib/useFunction", () => ({ useFunction: vi.fn() }));
vi.mock("@/viz", async (importOriginal) => {
  const React = await import("react");
  return {
    ...(await importOriginal<typeof import("@/viz")>()),
    TimeSeriesChart: (props: { series: { points: unknown[] }[] }) =>
      React.createElement(
        "div",
        { "data-testid": "ts-stub" },
        String(props.series[0]?.points.length ?? 0),
      ),
  };
});

function mockFunction(result: Record<string, unknown>) {
  vi.mocked(useFunction).mockReturnValue({ refetch: vi.fn(), ...result } as never);
}

function lastCall() {
  const calls = vi.mocked(useFunction).mock.calls;
  return calls[calls.length - 1]?.[0] as {
    code: string;
    params: Record<string, unknown>;
    enabled?: boolean;
  };
}

const DBNOMICS_PAYLOAD = {
  data: {
    series_name: "Test consumer prices",
    unit: "Index 2015=100",
    rows: [
      { date: "2026-01-01", value: 100 },
      { date: "2026-03-01", value: 103 },
    ],
    source_label: "DBnomics (db.nomics.world): IMF/TEST",
    retrieved_at: "2026-11-29T10:15:00+03:00",
    latest_observation: "2026-03-01",
    vintage_requested: "latest",
    vintage_applied: true,
  },
  sources: ["dbnomics"],
};

describe("MacroSeriesTile source picker", () => {
  beforeEach(() => {
    window.localStorage.clear();
    mockFunction({ state: "idle", data: undefined, error: undefined });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  it("reads FRED through ECST by default, with the catalog series", () => {
    mockFunction({
      state: "ok",
      data: { data: { rows: [{ date: "2026-01-01", value: 300 }] }, sources: ["fred"] },
    });
    render(<MacroSeriesTile />);
    expect(lastCall()).toMatchObject({
      code: "ECST",
      params: { series_id: "CPIAUCSL" },
      enabled: true,
    });
    expect(screen.getByRole("radio", { name: "FRED" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
  });

  it("does not call ECST for DBnomics until a valid series id is loaded", () => {
    render(<MacroSeriesTile />);
    fireEvent.click(screen.getByRole("radio", { name: "DBnomics" }));
    expect(lastCall()).toMatchObject({ code: "ECST", enabled: false });
    expect(screen.getByText("No DBnomics series")).toBeInTheDocument();
  });

  it("warns about a malformed DBnomics id and keeps it from loading", () => {
    render(<MacroSeriesTile />);
    fireEvent.click(screen.getByRole("radio", { name: "DBnomics" }));
    fireEvent.change(screen.getByLabelText("DBnomics series id"), {
      target: { value: "CPIAUCSL" },
    });
    fireEvent.submit(screen.getByRole("form", { name: "DBnomics series" }));
    expect(screen.getByText(/Use PROVIDER\/DATASET\/SERIES/)).toBeInTheDocument();
    expect(lastCall()).toMatchObject({ enabled: false });
  });

  it("loads a DBnomics series through ECST with source=dbnomics and remembers it", () => {
    mockFunction({ state: "ok", data: DBNOMICS_PAYLOAD });
    render(<MacroSeriesTile />);
    fireEvent.click(screen.getByRole("radio", { name: "DBnomics" }));
    fireEvent.change(screen.getByLabelText("DBnomics series id"), {
      target: { value: " IMF/TEST/CPI " },
    });
    fireEvent.submit(screen.getByRole("form", { name: "DBnomics series" }));
    expect(lastCall()).toMatchObject({
      code: "ECST",
      params: { source: "dbnomics", series_id: "IMF/TEST/CPI" },
      enabled: true,
    });
    expect(window.localStorage.getItem(widgetStorageKey("macro-dbnomics-id"))).toBe(
      JSON.stringify("IMF/TEST/CPI"),
    );
  });

  it("states the DBnomics source, the time read, the latest observation and the vintage", () => {
    mockFunction({ state: "ok", data: DBNOMICS_PAYLOAD });
    window.localStorage.setItem(
      widgetStorageKey("macro-source"),
      JSON.stringify("dbnomics"),
    );
    window.localStorage.setItem(
      widgetStorageKey("macro-dbnomics-id"),
      JSON.stringify("IMF/TEST/CPI"),
    );
    render(<MacroSeriesTile />);
    const footer = document.querySelector(".wgt__foot");
    expect(footer?.textContent).toContain("DBnomics (db.nomics.world): IMF/TEST");
    expect(footer?.textContent).toContain("As of 2026-11-29 10:15");
    expect(footer?.textContent).toContain("Unit: Index 2015=100");
    expect(footer?.textContent).toContain("Latest observation: 2026-03-01");
    expect(footer?.textContent).toContain("Vintage: latest");
  });

  it("names a pinned vintage that was not applied", () => {
    mockFunction({
      state: "ok",
      data: {
        data: {
          ...DBNOMICS_PAYLOAD.data,
          vintage_requested: "2024-04-25",
          vintage_applied: false,
        },
      },
    });
    render(<MacroSeriesTile />);
    expect(document.querySelector(".wgt__foot")?.textContent).toContain(
      "Vintage 2024-04-25: not applied",
    );
  });

  it("shows the provider reason with gaps kept and no zero rows", () => {
    mockFunction({
      state: "ok",
      data: {
        data: {
          rows: [],
          status: "provider_unavailable",
          reason: "DBnomics not_found: DBnomics has no series IMF/TEST/NOPE.",
        },
      },
    });
    window.localStorage.setItem(
      widgetStorageKey("macro-source"),
      JSON.stringify("dbnomics"),
    );
    window.localStorage.setItem(
      widgetStorageKey("macro-dbnomics-id"),
      JSON.stringify("IMF/TEST/NOPE"),
    );
    render(<MacroSeriesTile />);
    expect(screen.getByText(/not_found/)).toBeInTheDocument();
    expect(screen.getByTestId("macro-latest-value")).toHaveTextContent("—");
  });
});

describe("MacroSeriesTile honesty", () => {
  beforeEach(() => {
    window.localStorage.clear();
    mockFunction({ state: "idle", data: undefined, error: undefined });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  it("does not show a FRED value under an empty DBnomics state", () => {
    mockFunction({
      state: "ok",
      data: { data: { rows: [{ date: "2026-01-01", value: 300 }] }, sources: ["fred"] },
    });
    render(<MacroSeriesTile />);
    fireEvent.click(screen.getByRole("radio", { name: "DBnomics" }));
    expect(screen.getByText("No DBnomics series")).toBeInTheDocument();
    expect(screen.getByTestId("macro-latest-value")).toHaveTextContent("—");
    expect(screen.getByTestId("macro-change")).toHaveTextContent("—");
    expect(screen.queryByText("300")).toBeNull();
  });

  it("names DBnomics as the source of a failed load, never an internal code", () => {
    mockFunction({
      state: "ok",
      data: {
        data: {
          rows: [],
          status: "provider_unavailable",
          reason: "DBnomics not_found: DBnomics has no series IMF/TEST/NOPE.",
        },
        sources: ["no_live_source"],
      },
    });
    window.localStorage.setItem(widgetStorageKey("macro-source"), JSON.stringify("dbnomics"));
    window.localStorage.setItem(
      widgetStorageKey("macro-dbnomics-id"),
      JSON.stringify("IMF/TEST/NOPE"),
    );
    render(<MacroSeriesTile />);
    const footer = document.querySelector(".wgt__foot");
    expect(footer?.textContent).toContain("DBnomics (db.nomics.world)");
    expect(footer?.textContent).not.toContain("no_live_source");
  });

  it("passes a DBnomics gap to the chart as a point with no value and keeps the change honest", () => {
    mockFunction({
      state: "ok",
      data: {
        data: {
          ...DBNOMICS_PAYLOAD.data,
          rows: [
            { date: "2026-01-01", value: 100 },
            { date: "2026-02-01", value: null },
            { date: "2026-03-01", value: 103 },
          ],
        },
        sources: ["dbnomics"],
      },
    });
    window.localStorage.setItem(widgetStorageKey("macro-source"), JSON.stringify("dbnomics"));
    window.localStorage.setItem(
      widgetStorageKey("macro-dbnomics-id"),
      JSON.stringify("IMF/TEST/CPI"),
    );
    render(<MacroSeriesTile />);
    expect(screen.getByTestId("ts-stub")).toHaveTextContent("3");
    expect(screen.getByTestId("macro-latest-value")).toHaveTextContent("103");
    // The change is against the previous real value (100), not against the gap.
    expect(screen.getByTestId("macro-change")).toHaveTextContent("+3");
  });
});
