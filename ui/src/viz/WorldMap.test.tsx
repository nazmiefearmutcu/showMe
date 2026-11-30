import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { WorldMap, headingDegrees, headingVector, shapeFromDrag } from "./WorldMap";

describe("WorldMap", () => {
  it("says why the map is empty instead of painting zeros", () => {
    render(<WorldMap title="Events" values={{ USA: null }} />);
    expect(screen.getByRole("status")).toHaveTextContent("No country values or locations to plot.");
  });

  it("renders the frame, category legend and colour scale for real data", () => {
    render(
      <WorldMap
        title="Conflict events"
        values={{ USA: 3, TUR: 7 }}
        markers={[
          { id: "a", lat: 39.9, lon: 32.8, label: "Ankara", category: "Protest" },
          { id: "b", lat: 50.4, lon: 30.5, label: "Kyiv", category: "Battle" },
        ]}
        source="ACLED"
        asOf="2026-11-28"
        exportName="events-map"
      />,
    );
    expect(screen.getByRole("img", { name: "Conflict events — world map" })).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Series" })).toHaveTextContent("Protest");
    expect(screen.getByLabelText("Value colour scale")).toHaveTextContent("3");
    expect(screen.getByText("CSV")).toBeInTheDocument();
    expect(screen.getByText("Source: ACLED")).toBeInTheDocument();
  });
});

describe("WorldMap drawn areas and trails", () => {
  it("draws a rectangle from a drag in draw mode and reports it", () => {
    const onAreaDrawn = vi.fn();
    render(<WorldMap title="Area" drawMode="rect" onAreaDrawn={onAreaDrawn} />);
    const host = screen.getByRole("img", { name: "Area — world map" });
    fireEvent.pointerDown(host, { clientX: 100, clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(host, { clientX: 150, clientY: 140, pointerId: 1 });
    fireEvent.pointerUp(host, { clientX: 150, clientY: 140, pointerId: 1 });
    expect(onAreaDrawn).toHaveBeenCalledTimes(1);
    expect(onAreaDrawn.mock.calls[0][0].kind).toBe("rect");
  });

  it("draws a circle centred on the press in circle mode", () => {
    const onAreaDrawn = vi.fn();
    render(<WorldMap title="Circle" drawMode="circle" onAreaDrawn={onAreaDrawn} />);
    const host = screen.getByRole("img", { name: "Circle — world map" });
    fireEvent.pointerDown(host, { clientX: 100, clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(host, { clientX: 180, clientY: 100, pointerId: 1 });
    fireEvent.pointerUp(host, { clientX: 180, clientY: 100, pointerId: 1 });
    expect(onAreaDrawn).toHaveBeenCalledTimes(1);
    const area = onAreaDrawn.mock.calls[0][0];
    expect(area.kind).toBe("circle");
    expect(area.radiusKm).toBeGreaterThan(0);
  });

  it("does not report a press without movement, so a click never draws an empty shape", () => {
    const onAreaDrawn = vi.fn();
    render(<WorldMap title="Still" drawMode="rect" onAreaDrawn={onAreaDrawn} />);
    const host = screen.getByRole("img", { name: "Still — world map" });
    fireEvent.pointerDown(host, { clientX: 50, clientY: 50, pointerId: 1 });
    fireEvent.pointerUp(host, { clientX: 50, clientY: 50, pointerId: 1 });
    expect(onAreaDrawn).not.toHaveBeenCalled();
  });

  it("reports nothing when draw mode is off", () => {
    const onAreaDrawn = vi.fn();
    render(<WorldMap title="Pan" onAreaDrawn={onAreaDrawn} />);
    const host = screen.getByRole("img", { name: "Pan — world map" });
    fireEvent.pointerDown(host, { clientX: 100, clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(host, { clientX: 160, clientY: 140, pointerId: 1 });
    fireEvent.pointerUp(host, { clientX: 160, clientY: 140, pointerId: 1 });
    expect(onAreaDrawn).not.toHaveBeenCalled();
  });

  it("shapeFromDrag builds a rectangle between two corners and a circle from the press", () => {
    expect(shapeFromDrag("rect", { lat: 60, lon: 10 }, 50, 0)).toEqual({
      kind: "rect",
      latMin: 50,
      lonMin: 0,
      latMax: 60,
      lonMax: 10,
    });
    const circle = shapeFromDrag("circle", { lat: 0, lon: 0 }, 1, 0);
    expect(circle).toMatchObject({ kind: "circle", lat: 0, lon: 0 });
    expect((circle as { radiusKm: number }).radiusKm).toBeCloseTo(111.2, 0);
  });

  it("accepts a trail and an overlay shape without changing the empty state", () => {
    render(
      <WorldMap
        title="Track"
        trail={[
          { lat: 1, lon: 2 },
          { lat: 3, lon: 4 },
        ]}
        areaShape={{ kind: "circle", lat: 1, lon: 1, radiusKm: 5 }}
        trailColor="#abc"
      />,
    );
    expect(screen.getByRole("img", { name: "Track — world map" })).toBeInTheDocument();
  });
});

describe("WorldMap heading arrows", () => {
  // Identity-style projection: x grows east, y grows south (screen coordinates).
  const project = (lon: number, lat: number): [number, number] => [lon, -lat];

  it("accepts only usable headings and reports no arrow for the rest", () => {
    expect(headingDegrees(0)).toBe(0);
    expect(headingDegrees(360)).toBe(360);
    expect(headingDegrees(null)).toBeNull();
    expect(headingDegrees(undefined)).toBeNull();
    expect(headingDegrees(Number.NaN)).toBeNull();
    expect(headingDegrees(511)).toBeNull();
    expect(headingDegrees(-1)).toBeNull();
  });

  it("points north up the screen and east to the right", () => {
    const north = headingVector(0, 0, 0, project);
    expect(north?.[0]).toBeCloseTo(0, 6);
    expect(north?.[1]).toBeCloseTo(-1, 6);
    const east = headingVector(0, 0, 90, project);
    expect(east?.[0]).toBeCloseTo(1, 6);
    expect(east?.[1]).toBeCloseTo(0, 6);
    const south = headingVector(0, 0, 180, project);
    expect(south?.[1]).toBeCloseTo(1, 6);
  });

  it("draws no north arrow at the pole, where north has no screen direction", () => {
    // Before the origin clamp, a pin at 89.95 degrees pointed south for heading 0.
    expect(headingVector(89.95, 0, 0, project)).toBeNull();
    const east = headingVector(89.95, 0, 90, project);
    expect(east?.[0]).toBeGreaterThan(0);
  });

  it("returns a unit vector for every heading", () => {
    for (const h of [15, 77, 200, 333]) {
      const v = headingVector(40, 10, h, project);
      expect(v).not.toBeNull();
      expect(Math.hypot(v![0], v![1])).toBeCloseTo(1, 6);
    }
  });
});
