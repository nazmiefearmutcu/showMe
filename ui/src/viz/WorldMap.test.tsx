import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { WorldMap } from "./WorldMap";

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
