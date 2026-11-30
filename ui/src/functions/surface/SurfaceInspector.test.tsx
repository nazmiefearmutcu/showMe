/**
 * Surface inspector: the four tabs render, Raw JSON is the exact payload, the Chart source
 * lists only finite cells, and the Log shows each provider fallback error.
 */
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SurfaceInspector, inspectorGridFromSurfaceData, lineageFromEnvelope } from "./SurfaceInspector";

const payload = {
  status: "ok",
  surface_grid: {
    x: [0, 1],
    y: [0],
    x_labels: ["100", "110"],
    y_labels: ["30"],
    z: [[0.2, null]],
  },
  lineage: {
    fetch_log: [
      {
        source: "yfinance",
        target: "chain",
        ok: false,
        error: "rate limited",
        rows: 0,
        ms: 812,
      },
      { source: "fred", target: "curve", ok: true, rows: 12, ms: 90 },
    ],
  },
};

const grid = {
  x_labels: ["100", "110"],
  y_labels: ["30"],
  z: [[0.2, null]],
};

describe("SurfaceInspector", () => {
  it("renders the four tabs and opens on Summary", () => {
    render(
      <SurfaceInspector
        payload={payload}
        grid={grid}
        lineage={payload.lineage}
        exportName="ivol-test"
        summary={[{ label: "Source", value: "yfinance" }]}
      />,
    );
    const tabs = screen.getByRole("tablist", { name: "Inspector tabs" });
    for (const label of ["Summary", "Raw JSON", "Chart source", "Log"]) {
      expect(within(tabs).getByRole("tab", { name: label })).toBeTruthy();
    }
    expect(screen.getByText("yfinance")).toBeTruthy();
  });

  it("Raw JSON is the exact payload, with copy and download actions", () => {
    render(
      <SurfaceInspector
        payload={payload}
        grid={grid}
        lineage={payload.lineage}
        exportName="x"
      />,
    );
    fireEvent.click(screen.getByRole("tab", { name: "Raw JSON" }));
    const raw = screen.getByTestId("surface-raw");
    expect(JSON.parse(raw.textContent ?? "")).toEqual(payload);
    expect(screen.getByRole("button", { name: "Download JSON" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy JSON" })).toBeTruthy();
  });

  it("Chart source lists the finite cells only and never the gaps", () => {
    render(
      <SurfaceInspector payload={payload} grid={grid} lineage={null} exportName="x" />,
    );
    fireEvent.click(screen.getByRole("tab", { name: "Chart source" }));
    expect(screen.getByText(/1 finite cell\(s\)/)).toBeTruthy();
    const rows = screen.getAllByRole("row");
    // header row + one finite cell
    expect(rows).toHaveLength(2);
    expect(rows[1]?.textContent).toContain("0.2000");
  });

  it("Log shows each fallback error next to the successful fetch", () => {
    render(
      <SurfaceInspector
        payload={payload}
        grid={grid}
        lineage={payload.lineage}
        exportName="x"
      />,
    );
    fireEvent.click(screen.getByRole("tab", { name: "Log" }));
    const log = screen.getByTestId("surface-log");
    expect(within(log).getByText("rate limited")).toBeTruthy();
    expect(within(log).getByText("ok")).toBeTruthy();
    expect(within(log).getByText("812")).toBeTruthy();
  });

  it("Log says so when no provider fetch was recorded", () => {
    render(
      <SurfaceInspector payload={payload} grid={grid} lineage={null} exportName="x" />,
    );
    fireEvent.click(screen.getByRole("tab", { name: "Log" }));
    expect(screen.getByText("No provider fetches were logged for this view.")).toBeTruthy();
  });

  it("adapts viz SurfaceData into the inspector grid, keeping gaps as null", () => {
    const adapted = inspectorGridFromSurfaceData({
      x: [0, 1],
      y: [0],
      z: [[0.3, null]],
      xLabel: "Strike",
      yLabel: "DTE",
      zLabel: "IV",
      xTickLabels: ["100", "110"],
    });
    expect(adapted).toEqual({
      x_labels: ["100", "110"],
      y_labels: ["0"],
      z: [[0.3, null]],
    });
    expect(inspectorGridFromSurfaceData(null)).toBeNull();
  });
});

describe("lineageFromEnvelope", () => {
  const grid = {
    x_labels: ["90", "100"],
    y_labels: ["1M"],
    z: [[10, null]],
  };

  it("joins the provider chain, counts only finite cells and keeps timing", () => {
    const lineage = lineageFromEnvelope({
      sources: ["yfinance", "fred"],
      sourceLabel: "yfinance, fred",
      asOf: "2026-11-29",
      ok: true,
      elapsedMs: 412.4,
      grid,
    });
    expect(lineage.sources).toEqual(["yfinance", "fred"]);
    expect(lineage.as_of).toBe("2026-11-29");
    expect(lineage.fetch_log?.[0]).toMatchObject({
      source: "yfinance -> fred",
      target: "2 x 1 grid",
      ok: true,
      rows: 1,
      ms: 412.4,
      error: null,
    });
  });

  it("states the provider reason on a failed request and leaves unknown timing null", () => {
    const lineage = lineageFromEnvelope({
      sources: [],
      sourceLabel: "none",
      ok: false,
      reason: "no vol source configured",
      grid: null,
    });
    expect(lineage.fetch_log).toEqual([
      {
        source: "none",
        target: "surface",
        ok: false,
        rows: null,
        ms: null,
        error: "no vol source configured",
      },
    ]);
  });

  it("keeps a fallback reason as its own row when the request still succeeded", () => {
    const lineage = lineageFromEnvelope({
      sources: ["fred"],
      sourceLabel: "fred",
      ok: true,
      reason: "yfinance timed out, used FRED",
    });
    expect(lineage.fetch_log?.[1]).toMatchObject({ source: "fallback", error: "yfinance timed out, used FRED" });
  });
});
