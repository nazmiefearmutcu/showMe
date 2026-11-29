import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import { useFunction } from "@/lib/useFunction";
import { VesselSummaryTile } from "./VesselSummaryTile";
import { renderHomeWidget } from "./WidgetBodies";
import { WIDGET_KIND_IDS } from "../widget-registry";

vi.mock("@/lib/useFunction", () => ({ useFunction: vi.fn() }));

function mockSummary(data: Record<string, unknown> | null, state = "ok") {
  vi.mocked(useFunction).mockReturnValue({
    state,
    refetch: vi.fn(),
    data: data == null ? undefined : { data, sources: [], metadata: {}, warnings: [] },
  } as never);
}

beforeEach(() => {
  vi.mocked(useFunction).mockReset();
});

describe("VesselSummaryTile", () => {
  it("is registered as a home widget kind and has a body", () => {
    expect(WIDGET_KIND_IDS.has("vessel-summary")).toBe(true);
    expect(renderHomeWidget("vessel-summary")).not.toBeUndefined();
  });

  it("requests the VSLS summary by its function code (cadence lives in the live policy)", () => {
    mockSummary(null, "loading");
    render(<VesselSummaryTile />);
    expect(useFunction).toHaveBeenCalledWith({ code: "VSLS" });
  });

  it("without the key names the key and shows no vessel figures", () => {
    mockSummary({
      status: "key_missing",
      reason:
        "AISStream is free but needs a key. Set AISSTREAM_API_KEY (free account at aisstream.io).",
      env: "AISSTREAM_API_KEY",
      vessels_loaded: null,
      moving: null,
    });
    render(<VesselSummaryTile />);
    const missing = screen.getByTestId("vessel-key-missing");
    expect(missing).toHaveTextContent("AISSTREAM_API_KEY");
    expect(
      within(missing).getByText("AISSTREAM_API_KEY", { selector: "code" }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("vessel-summary-stats")).toBeNull();
    expect(screen.getByText(/not configured/)).toBeInTheDocument();
  });

  it("with a key shows the count, the speed summary and the time of the newest fix", () => {
    mockSummary({
      status: "ok",
      vessels_loaded: 3,
      moving: 1,
      anchored: 1,
      speed_unknown: 1,
      avg_speed_kn: 6.3,
      max_speed_kn: 12.4,
      as_of: "2026-11-29T10:05:00Z",
      window_hours: 2,
      env: "AISSTREAM_API_KEY",
    });
    render(<VesselSummaryTile />);
    expect(screen.getByTestId("vessel-stat-loaded")).toHaveTextContent("3");
    expect(screen.getByTestId("vessel-stat-loaded")).toHaveTextContent(
      "Vessels seen (2 h)",
    );
    expect(screen.getByTestId("vessel-stat-moving")).toHaveTextContent("1");
    expect(screen.getByTestId("vessel-stat-avg")).toHaveTextContent("6.3 kn");
    expect(screen.getByTestId("vessel-stat-max")).toHaveTextContent("12.4 kn");
    expect(screen.getByText("As of 10:05:00 UTC")).toBeInTheDocument();
    expect(screen.getByText(/AISStream via local store/)).toBeInTheDocument();
  });

  it("shows dashes instead of zeros when speed is not reported", () => {
    mockSummary({
      status: "ok",
      vessels_loaded: 2,
      moving: null,
      anchored: null,
      speed_unknown: 2,
      avg_speed_kn: null,
      max_speed_kn: null,
      as_of: "2026-11-29T10:05:00Z",
    });
    render(<VesselSummaryTile />);
    expect(screen.getByTestId("vessel-stat-moving")).toHaveTextContent("—");
    expect(screen.getByTestId("vessel-stat-avg")).toHaveTextContent("—");
    expect(screen.getByTestId("vessel-stat-max")).toHaveTextContent("—");
    expect(screen.getByTestId("vessel-stat-unknown")).toHaveTextContent("2");
  });

  it("with a key but an empty store says so and shows no as-of time", () => {
    mockSummary({
      status: "empty",
      vessels_loaded: 0,
      moving: null,
      avg_speed_kn: null,
      as_of: null,
    });
    render(<VesselSummaryTile />);
    expect(screen.getByText(/No vessel positions are stored yet/)).toBeInTheDocument();
    expect(screen.getByTestId("vessel-stat-loaded")).toHaveTextContent("0");
    expect(screen.getByText(/no data yet/)).toBeInTheDocument();
  });

  it("shows a loading line before the first answer", () => {
    mockSummary(null, "loading");
    render(<VesselSummaryTile />);
    expect(screen.getByText("Loading vessel summary")).toBeInTheDocument();
    expect(screen.queryByTestId("vessel-stat-loaded")).toBeNull();
  });
});
