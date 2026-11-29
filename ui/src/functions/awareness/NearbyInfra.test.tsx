import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NearbyInfra, rowLocation } from "./NearbyInfra";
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

beforeEach(() => {
  useFunctionMock.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("NearbyInfra", () => {
  it("says a story without a geocode is not looked up, and does not call the function", () => {
    useFunctionMock.mockReturnValue({ state: "idle", refetch: () => undefined });
    render(<NearbyInfra row={row()} />);
    expect(screen.getByText(/no geocoded location/i)).toBeInTheDocument();
    expect(useFunctionMock).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: false }),
    );
  });

  it("looks up a located story with its coordinates and the 150 km radius", () => {
    ready({ status: "no_results", items: [], reason: "none", kinds_missing: [] });
    render(<NearbyInfra row={row({ lat: 51.5, lon: -0.12 })} />);
    expect(useFunctionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "NINF",
        params: { lat: 51.5, lon: -0.12, radius_km: 150 },
        enabled: true,
      }),
    );
  });

  it("lists items nearest first with distance and attribution", () => {
    ready({
      status: "ok",
      items: [
        { kind: "port", name: "Felixstowe", distance_km: 12.34, source: "wpi" },
        { kind: "airport", name: "Stansted", distance_km: 60.0, source: "ourairports" },
      ],
      kinds_missing: ["power_plant"],
      attribution: "World Port Index (public domain)",
      as_of: "2026-01-01",
    });
    render(<NearbyInfra row={row({ lat: 51.9, lon: 1.2 })} />);
    expect(screen.getByText("Felixstowe")).toBeInTheDocument();
    expect(screen.getByText("12.3 km")).toBeInTheDocument();
    expect(screen.getByText("Stansted")).toBeInTheDocument();
    expect(
      screen.getByText(/Not covered by the dataset: Power plants/),
    ).toBeInTheDocument();
    expect(screen.getByText(/World Port Index \(public domain\)/)).toBeInTheDocument();
  });

  it("names a missing dataset instead of showing an empty list", () => {
    ready({
      status: "dataset_missing",
      items: [],
      reason: "The bundled infrastructure dataset is not installed at nearby_infra.json.",
    });
    render(<NearbyInfra row={row({ lat: 51.9, lon: 1.2 })} />);
    expect(screen.getByRole("note")).toHaveTextContent("not installed");
    expect(screen.queryByText(/Nothing within/)).toBeNull();
  });

  it("states a no-results case with the reason from the backend", () => {
    ready({
      status: "no_results",
      items: [],
      reason: "No port in the dataset within 150 km.",
    });
    render(<NearbyInfra row={row({ lat: 0, lon: 0 })} />);
    expect(screen.getByText("No port in the dataset within 150 km.")).toBeInTheDocument();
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

describe("rowLocation", () => {
  it("accepts only finite in-range coordinates", () => {
    expect(rowLocation(row({ lat: 10, lon: 20 }))).toEqual({ lat: 10, lon: 20 });
    expect(rowLocation(row({ lat: 91, lon: 0 }))).toBeNull();
    expect(rowLocation(row({ lat: 0, lon: 181 }))).toBeNull();
    expect(rowLocation(row({ lat: null, lon: 0 }))).toBeNull();
    expect(rowLocation(row())).toBeNull();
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
