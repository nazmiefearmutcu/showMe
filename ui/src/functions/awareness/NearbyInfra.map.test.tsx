import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NearbyInfra, infraMarkers, type NinfItem } from "./NearbyInfra";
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
    lat: 51.5,
    lon: -0.1,
    ...extra,
  } as NewsRow;
}

function ready(data: unknown) {
  useFunctionMock.mockReturnValue({
    state: "ok",
    data: {
      code: "NINF",
      data,
      metadata: {},
      sources: [],
      warnings: [],
      fetched_at: "",
      elapsed_ms: null,
    },
    refetch: () => undefined,
  });
}

const HEATHROW: NinfItem = {
  kind: "airport",
  name: "Heathrow",
  distance_km: 22.4,
  lat: 51.47,
  lon: -0.45,
};
const DOCK: NinfItem = {
  kind: "port",
  name: "Royal Docks",
  distance_km: 9.1,
  lat: 51.5,
  lon: 0.05,
};
const UNPLACED: NinfItem = { kind: "military", name: "Depot", distance_km: 80 };

beforeEach(() => {
  useFunctionMock.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("infraMarkers", () => {
  it("puts the story first and then each located item with its kind and distance", () => {
    const markers = infraMarkers([HEATHROW, DOCK], { lat: 51.5, lon: -0.1 });
    expect(markers.map((m) => m.id)).toEqual(["story", "infra-0", "infra-1"]);
    expect(markers[0]).toMatchObject({ label: "Story location", lat: 51.5, lon: -0.1 });
    expect(markers[1]).toMatchObject({
      label: "Heathrow",
      category: "Airport",
      lat: 51.47,
    });
    expect(markers[1].detail).toEqual(["Airport", "22.4 km from the story"]);
  });

  it("leaves out items without coordinates instead of plotting them at zero", () => {
    const markers = infraMarkers([UNPLACED, DOCK], null);
    expect(markers.map((m) => m.label)).toEqual(["Royal Docks"]);
  });

  it("adds no story marker when there is no story point", () => {
    expect(infraMarkers([], null)).toEqual([]);
  });

  it("drops a non-finite coordinate", () => {
    const bad: NinfItem = {
      kind: "port",
      name: "Broken",
      distance_km: 1,
      lat: Number.NaN,
      lon: 2,
    };
    expect(infraMarkers([bad], null)).toEqual([]);
  });
});

describe("NearbyInfra map", () => {
  it("plots located infrastructure on a map inside a collapsed disclosure, counted honestly", () => {
    ready({
      status: "ok",
      items: [HEATHROW, DOCK, UNPLACED],
      counts: { airport: 1, port: 1, military: 1 },
      center: { lat: 51.5, lon: -0.1 },
      attribution: "OpenStreetMap contributors (ODbL)",
      as_of: "2026-11-08T09:20:00Z",
    });
    render(<NearbyInfra row={row()} />);
    const disclosure = screen.getByText(/Map · 2 of 3 located/).closest("details");
    expect(disclosure).not.toBeNull();
    expect(disclosure).not.toHaveAttribute("open");
    expect(screen.getByTestId("ninf-map")).toBeInTheDocument();
    expect(screen.getByText(/Zoom in on the map/)).toBeInTheDocument();
  });

  it("does not draw a map when no item has coordinates and the story has none to show", () => {
    ready({
      status: "ok",
      items: [UNPLACED],
      counts: { military: 1 },
      center: null,
    });
    // No coordinates on the story: the lookup geocodes its named place instead.
    const placeOnly = row({
      lat: undefined,
      lon: undefined,
      entities: [{ id: "dover", name: "Dover", type: "location" }],
    } as Partial<NewsRow>);
    render(<NearbyInfra row={placeOnly} />);
    expect(screen.queryByTestId("ninf-map")).toBeNull();
    expect(screen.getByText("Depot")).toBeInTheDocument();
  });

  it("keeps the named no-results message and does not draw a map when nothing is within the radius", () => {
    ready({
      status: "no_results",
      items: [],
      counts: {},
      center: { lat: 51.5, lon: -0.1 },
    });
    render(<NearbyInfra row={row()} />);
    expect(screen.getByText(/No infrastructure within 150 km/)).toBeInTheDocument();
    expect(screen.queryByTestId("ninf-map")).toBeNull();
  });
});
