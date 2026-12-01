import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NearbyInfra, rowLocation, rowPlace } from "./NearbyInfra";
import { SentimentChip, sentimentScalePercent, sentimentTitle } from "./SentimentChip";
import type { NewsRow } from "./news-types";

const useFunctionMock = vi.fn();

vi.mock("@/lib/useFunction", () => ({
  useFunction: (...args: unknown[]) => useFunctionMock(...args),
}));

function row(extra: Partial<NewsRow> = {}): NewsRow {
  return {
    id: "n1",
    title: "Port strike",
    publisher: "Wire",
    publisher_tier: 2,
    published_at: "2026-11-08T09:14:00Z",
    symbols: [],
    countries: [],
    topics: [],
    asset_classes: [],
    entities: [],
    sentiment: "neutral",
    sentiment_score: 0,
    importance: 40,
    quality_label: "standard",
    quality_score: 50,
    quality_reasons: [],
    story_size: 1,
    is_paywalled: false,
    ...extra,
  } as NewsRow;
}

function ready(data: unknown) {
  useFunctionMock.mockReturnValue({
    state: "ok",
    data: { code: "NINF", data, metadata: {}, sources: [], warnings: [], fetched_at: "", elapsed_ms: null },
    refetch: () => undefined,
  });
}

beforeEach(() => {
  useFunctionMock.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("NearbyInfra", () => {
  it("says a story with no located place is not looked up, and does not call the function", () => {
    useFunctionMock.mockReturnValue({ state: "idle", refetch: () => undefined });
    render(<NearbyInfra row={row()} />);
    expect(screen.getByText(/no located place/i)).toBeInTheDocument();
    expect(useFunctionMock).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
  });

  it("looks up a located story with its coordinates and the 150 km radius", () => {
    ready({ status: "no_results", items: [], reason: "none", counts: {} });
    render(<NearbyInfra row={row({ lat: 51.5, lon: -0.12 })} />);
    expect(useFunctionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "NINF",
        params: { lat: 51.5, lon: -0.12, radius_km: 150 },
        enabled: true,
      }),
    );
  });

  it("geocodes the first named place when the story has no coordinates", () => {
    ready({ status: "no_results", items: [], reason: "none", counts: {} });
    render(
      <NearbyInfra
        row={row({
          entities: [
            { type: "country", id: "GB", name: "United Kingdom" },
            { type: "city", id: "c1", name: "Rotterdam" },
          ],
        })}
      />,
    );
    expect(useFunctionMock).toHaveBeenCalledWith(
      expect.objectContaining({ params: { place: "Rotterdam", radius_km: 150 }, enabled: true }),
    );
  });

  it("lists items nearest first with kind, distance and OpenStreetMap attribution", () => {
    ready({
      status: "ok",
      kinds_requested: ["airport", "military", "power_plant", "port"],
      items: [
        { kind: "port", kind_label: "Port", name: "Felixstowe", distance_km: 12.34 },
        { kind: "airport", kind_label: "Airport", name: "Stansted", distance_km: 60.0 },
      ],
      counts: { port: 1, airport: 1 },
      attribution: "© OpenStreetMap contributors (ODbL), via Overpass API",
      as_of: "2026-11-29T10:00:00+00:00",
    });
    render(<NearbyInfra row={row({ lat: 51.9, lon: 1.2 })} />);
    expect(screen.getByText("Felixstowe")).toBeInTheDocument();
    expect(screen.getByText("12.3 km")).toBeInTheDocument();
    expect(screen.getByText("Stansted")).toBeInTheDocument();
    expect(screen.getByText(/None found within 150 km: Military sites, Power plants/)).toBeInTheDocument();
    expect(screen.getByText(/© OpenStreetMap contributors \(ODbL\)/)).toBeInTheDocument();
    expect(screen.getByText(/as of 2026-11-29 10:00 UTC/)).toBeInTheDocument();
  });

  it("draws the distance of each item as a kit bar chart, and draws none when nothing is within range", () => {
    ready({
      status: "ok",
      kinds_requested: ["airport", "port"],
      items: [
        { kind: "port", kind_label: "Port", name: "Felixstowe", distance_km: 12.34 },
        { kind: "airport", kind_label: "Airport", name: "Stansted", distance_km: 60.0 },
      ],
      counts: { port: 1, airport: 1 },
      as_of: "2026-11-29T10:00:00+00:00",
    });
    const { container, unmount } = render(<NearbyInfra row={row({ lat: 51.9, lon: 1.2 })} />);
    expect(container.querySelector('[data-testid="ninf-distance-chart"]')).not.toBeNull();
    unmount();

    ready({ status: "no_results", items: [], counts: {}, kinds_requested: ["airport"], reason: "No airports in OpenStreetMap within 150 km of this location." });
    const empty = render(<NearbyInfra row={row({ lat: 51.9, lon: 1.2 })} />);
    expect(empty.container.querySelector('[data-testid="ninf-distance-chart"]')).toBeNull();
    expect(screen.getByText(/No airports in OpenStreetMap within 150 km/)).toBeInTheDocument();
  });

  it("says a failed Overpass lookup is unknown, not an empty list", () => {
    ready({
      status: "provider_unavailable",
      items: [],
      reason: "Overpass answered rate limited, try again later.",
      counts: {},
    });
    render(<NearbyInfra row={row({ lat: 51.9, lon: 1.2 })} />);
    const note = screen.getByRole("note");
    expect(note).toHaveTextContent("unknown here, not absent");
    expect(note).toHaveTextContent("rate limited");
    expect(screen.queryByText(/No infrastructure within/)).toBeNull();
  });

  it("states a no-results case with the reason from the backend", () => {
    ready({
      status: "no_results",
      items: [],
      counts: {},
      reason: "No airports, ports in OpenStreetMap within 150 km of this location.",
    });
    render(<NearbyInfra row={row({ lat: 0, lon: 0 })} />);
    expect(screen.getByText(/No airports, ports in OpenStreetMap within 150 km/)).toBeInTheDocument();
  });

  it("names the geocoded place when a place name was located", () => {
    ready({
      status: "no_results",
      items: [],
      counts: {},
      reason: "none",
      geocode: { name: "Rotterdam, Netherlands", source: "OpenStreetMap Nominatim", query: "Rotterdam" },
    });
    render(<NearbyInfra row={row({ entities: [{ type: "city", id: "c1", name: "Rotterdam" }] })} />);
    expect(screen.getByText(/Located near Rotterdam, Netherlands \(OpenStreetMap Nominatim\)/)).toBeInTheDocument();
  });

  it("names a failed geocode as the reason instead of showing a zero", () => {
    ready({ status: "no_geocode", items: [], reason: "No place found for 'Nowhere'." });
    render(<NearbyInfra row={row({ entities: [{ type: "city", id: "c1", name: "Nowhere" }] })} />);
    expect(screen.getByRole("note")).toHaveTextContent("No place found");
  });

  it("shows a loading and an error state", () => {
    useFunctionMock.mockReturnValue({ state: "loading", refetch: () => undefined });
    const { rerender } = render(<NearbyInfra row={row({ lat: 1, lon: 1 })} />);
    expect(screen.getByText(/Looking up nearby infrastructure/)).toBeInTheDocument();
    useFunctionMock.mockReturnValue({ state: "error", refetch: () => undefined });
    rerender(<NearbyInfra row={row({ lat: 1, lon: 1 })} />);
    expect(screen.getByText(/could not be loaded/)).toBeInTheDocument();
  });
});

describe("rowLocation and rowPlace", () => {
  it("accepts only finite in-range coordinates", () => {
    expect(rowLocation(row({ lat: 10, lon: 20 }))).toEqual({ lat: 10, lon: 20 });
    expect(rowLocation(row({ lat: 91, lon: 0 }))).toBeNull();
    expect(rowLocation(row({ lat: 0, lon: 181 }))).toBeNull();
    expect(rowLocation(row({ lat: null, lon: 0 }))).toBeNull();
    expect(rowLocation(row())).toBeNull();
  });

  it("returns the first named geocodable place and never a bare country", () => {
    expect(rowPlace(row({ entities: [{ type: "country", id: "GB", name: "UK" }] }))).toBeNull();
    expect(
      rowPlace(row({ entities: [{ type: "person", id: "p", name: "A. Person" }, { type: "place", id: "x", name: " Basra " }] })),
    ).toBe("Basra");
    expect(rowPlace(row({ entities: [{ type: "city", id: "c", name: "  " }] }))).toBeNull();
  });
});

describe("SentimentChip scale", () => {
  it("places the marker on a -1..+1 track and shades the neutral band", () => {
    expect(sentimentScalePercent(-1)).toBe(0);
    expect(sentimentScalePercent(0)).toBe(50);
    expect(sentimentScalePercent(1)).toBe(100);
    expect(sentimentScalePercent(3)).toBe(100);
  });

  it("names the scale and the neutral band in the tooltip", () => {
    const title = sentimentTitle(0.05, { model: "lexicon (aw-fin-1)" });
    expect(title).toContain("on a −1 to +1 scale");
    expect(title).toContain("neutral band ±0.15");
    expect(title).toContain("scored by lexicon (aw-fin-1)");
    expect(title.startsWith("Neutral")).toBe(true);
  });

  it("renders the band and the marker for a scored story", () => {
    const { container } = render(<SentimentChip score={-0.42} model="ProsusAI/finbert" />);
    const band = container.querySelector(".aw-sent__band") as HTMLElement;
    const mark = container.querySelector(".aw-sent__mark") as HTMLElement;
    expect(parseFloat(band.style.left)).toBeCloseTo(42.5, 6);
    expect(parseFloat(band.style.width)).toBeCloseTo(15, 6);
    expect(parseFloat(mark.style.left)).toBeCloseTo(29, 6);
    expect(container.querySelector(".aw-sent--neg")).not.toBeNull();
  });
});
