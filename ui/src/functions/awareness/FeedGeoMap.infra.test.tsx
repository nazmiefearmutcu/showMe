import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FeedGeoMap } from "./FeedGeoMap";
import type { NewsRow } from "./news-types";

const useFunctionMock = vi.fn();
let mapProps: { markers: Array<{ id: string; label: string; category?: string }> } | null =
  null;

vi.mock("@/lib/useFunction", () => ({
  useFunction: (...args: unknown[]) => useFunctionMock(...args),
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return {
    ...actual,
    WorldMap: (props: {
      markers: Array<{ id: string; label: string; category?: string }>;
    }) => {
      mapProps = props;
      return <div data-testid="feed-geo-map-stub" />;
    },
  };
});

function row(over: Partial<NewsRow> & { id: string }): NewsRow {
  return {
    title: `Headline ${over.id}`,
    url: `https://news.example/${over.id}`,
    publisher: "Reuters",
    publisher_tier: 1,
    published_at: "2026-11-28T10:00:00Z",
    symbols: [],
    countries: [],
    topics: [],
    asset_classes: [],
    entities: [],
    sentiment: "neutral",
    sentiment_score: 0,
    importance: 50,
    quality_label: "premium",
    quality_score: 90,
    quality_reasons: [],
    story_size: 1,
    is_paywalled: false,
    ...over,
  } as NewsRow;
}

function lookup(data: unknown, state = "ok") {
  useFunctionMock.mockReturnValue({
    state,
    data:
      state === "ok"
        ? {
            code: "NINF",
            data,
            metadata: {},
            sources: [],
            warnings: [],
            fetched_at: "",
            elapsed_ms: null,
          }
        : undefined,
    refetch: () => undefined,
  });
}

const PORT = { kind: "port", name: "Royal Docks", distance_km: 9.1, lat: 51.5, lon: 0.05 };
const AIRPORT = {
  kind: "airport",
  name: "Heathrow",
  distance_km: 22.4,
  lat: 51.47,
  lon: -0.45,
};

const STORY = row({
  id: "s1",
  title: "Port strike",
  lat: 51.5,
  lon: -0.1,
  countries: ["GB"],
});
const PLACE_ONLY = row({
  id: "s2",
  title: "Dover queue",
  entities: [{ id: "dover", name: "Dover", type: "location" }],
} as Partial<NewsRow> & { id: string });
const UNLOCATED = row({ id: "s3", title: "Markets close" });

function pick(value: string) {
  fireEvent.change(screen.getByRole("combobox"), { target: { value } });
}

beforeEach(() => {
  useFunctionMock.mockReset();
  mapProps = null;
  lookup(null, "idle");
});

afterEach(() => cleanup());

describe("FeedGeoMap nearby infrastructure", () => {
  it("offers only stories that can be looked up, and makes no lookup until one is picked", () => {
    render(
      <FeedGeoMap
        rows={[STORY, PLACE_ONLY, UNLOCATED]}
        windowLabel="24h window"
        activeEntity={null}
        onFilter={() => undefined}
      />,
    );
    const options = screen.getAllByRole("option").map((o) => o.textContent);
    expect(options).toEqual(["None, no lookup", "Port strike", "Dover queue"]);
    const last = useFunctionMock.mock.calls.at(-1)?.[0] as {
      code: string;
      enabled: boolean;
    };
    expect(last).toMatchObject({ code: "NINF", enabled: false });
  });

  it("looks up the picked story by its coordinates with the 150 km radius", () => {
    render(
      <FeedGeoMap
        rows={[STORY]}
        windowLabel="24h window"
        activeEntity={null}
        onFilter={() => undefined}
      />,
    );
    pick("s1");
    const last = useFunctionMock.mock.calls.at(-1)?.[0] as {
      code: string;
      enabled: boolean;
      params: Record<string, unknown>;
    };
    expect(last).toMatchObject({
      code: "NINF",
      enabled: true,
      params: { lat: 51.5, lon: -0.1, radius_km: 150 },
    });
  });

  it("looks up a place-only story by its geocodable place name", () => {
    render(
      <FeedGeoMap
        rows={[PLACE_ONLY]}
        windowLabel="24h window"
        activeEntity={null}
        onFilter={() => undefined}
      />,
    );
    pick("s2");
    const last = useFunctionMock.mock.calls.at(-1)?.[0] as {
      params: Record<string, unknown>;
    };
    expect(last.params).toEqual({ place: "Dover", radius_km: 150 });
  });

  it("plots the infrastructure next to the story markers and labels the source and count", () => {
    lookup({
      status: "ok",
      items: [PORT, AIRPORT],
      counts: { port: 1, airport: 1 },
      center: { lat: 51.5, lon: -0.1 },
      attribution: "OpenStreetMap contributors (ODbL)",
      as_of: "2026-11-28T10:20:00Z",
    });
    render(
      <FeedGeoMap
        rows={[STORY]}
        windowLabel="24h window"
        activeEntity={null}
        onFilter={() => undefined}
      />,
    );
    pick("s1");
    const ids = mapProps?.markers.map((m) => m.id) ?? [];
    expect(ids).toContain("infra-0");
    expect(ids).toContain("infra-1");
    expect(ids).toContain("story");
    expect(screen.getByTestId("feed-geo-infra-status")).toHaveTextContent(
      "2 within 150 km of “Port strike”, 2 plotted. OpenStreetMap contributors (ODbL) · as of 2026-11-28 10:20 UTC",
    );
  });

  it("states an empty radius as no infrastructure found, not as absence in the world", () => {
    lookup({
      status: "no_results",
      items: [],
      counts: {},
      center: { lat: 51.5, lon: -0.1 },
    });
    render(
      <FeedGeoMap
        rows={[STORY]}
        windowLabel="24h window"
        activeEntity={null}
        onFilter={() => undefined}
      />,
    );
    pick("s1");
    expect(screen.getByTestId("feed-geo-infra-status")).toHaveTextContent(
      "No infrastructure within 150 km of “Port strike” in OpenStreetMap.",
    );
    expect(mapProps?.markers.some((m) => m.id.startsWith("infra-"))).toBe(false);
  });

  it("names a provider outage as unknown rather than absent", () => {
    lookup({
      status: "provider_unavailable",
      reason: "Overpass answered HTTP 504.",
      items: [],
      counts: {},
    });
    render(
      <FeedGeoMap
        rows={[STORY]}
        windowLabel="24h window"
        activeEntity={null}
        onFilter={() => undefined}
      />,
    );
    pick("s1");
    expect(screen.getByTestId("feed-geo-infra-status")).toHaveTextContent(
      "The OpenStreetMap lookup failed, so infrastructure around “Port strike” is unknown, not absent. Overpass answered HTTP 504.",
    );
  });

  it("shows the loading state while the lookup runs", () => {
    lookup(null, "loading");
    render(
      <FeedGeoMap
        rows={[STORY]}
        windowLabel="24h window"
        activeEntity={null}
        onFilter={() => undefined}
      />,
    );
    pick("s1");
    expect(screen.getByTestId("feed-geo-infra-status")).toHaveTextContent(
      "Looking up infrastructure around “Port strike”.",
    );
  });
});
