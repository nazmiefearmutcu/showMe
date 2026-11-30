/**
 * VSL pane — render contract: honest key-missing state, KPIs from the payload, view-specific params,
 * validation before a request, and no refresh control.
 *
 * useFunction and WorldMap are replaced so each test drives one branch (the canvas map is not
 * available in jsdom).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { VSLPane, buildVslParams } from "./VSL";
import type { VslPayload } from "./vsl-model";

interface MockState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: VslPayload; fetched_at?: string } | undefined;
  error?: Error | null;
}

const mock: MockState = { state: "idle", data: undefined, error: null };
let lastParams: Record<string, unknown> | undefined;

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { code: string; params?: Record<string, unknown> }) => {
    lastParams = args.params;
    return {
      state: mock.state,
      data: mock.data,
      error: mock.error ?? undefined,
      refetch: vi.fn(),
    };
  },
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return {
    ...actual,
    WorldMap: (props: {
      markers?: { id: string }[];
      testId?: string;
      onSelectMarker?: (id: string) => void;
      trail?: { lat: number; lon: number }[] | null;
      drawMode?: "rect" | "circle" | null;
      areaShape?: { kind: string } | null;
      onAreaDrawn?: (area: unknown) => void;
    }) => (
      <>
        <div data-testid={props.testId ?? "map"}>markers:{props.markers?.length ?? 0}</div>
        <span data-testid="map-trail">trail:{props.trail?.length ?? 0}</span>
        <span data-testid="map-draw">draw:{props.drawMode ?? "off"}</span>
        <span data-testid="map-shape">shape:{props.areaShape?.kind ?? "none"}</span>
        <button
          type="button"
          data-testid="emit-rect"
          onClick={() =>
            props.onAreaDrawn?.({ kind: "rect", latMin: 50, lonMin: 0, latMax: 60, lonMax: 10 })
          }
        >
          emit rect
        </button>
        <button
          type="button"
          data-testid="emit-circle"
          onClick={() => props.onAreaDrawn?.({ kind: "circle", lat: 51.9, lon: 4.1, radiusKm: 8.5 })}
        >
          emit circle
        </button>
        <button
          type="button"
          data-testid="emit-big-circle"
          onClick={() => props.onAreaDrawn?.({ kind: "circle", lat: 0, lon: 0, radiusKm: 2000 })}
        >
          emit big circle
        </button>
        <button
          type="button"
          data-testid="pick-last-marker"
          onClick={() => {
            const last = props.markers?.[props.markers.length - 1];
            if (last) props.onSelectMarker?.(last.id);
          }}
        >
          pick last marker
        </button>
      </>
    ),
  };
});

function setPayload(payload: VslPayload | undefined) {
  mock.state = payload ? "ok" : "idle";
  mock.data = payload ? { data: payload, fetched_at: "2026-11-29T12:00:00Z" } : undefined;
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  setPayload(undefined);
  lastParams = undefined;
});

describe("buildVslParams", () => {
  it("sends only the parameters the view reads", () => {
    const applied = {
      imo: "9321483",
      mmsi: "211000001",
      bbox: "50,0,60,10",
      query: "Rotterdam",
    };
    expect(buildVslParams("fleet", applied)).toEqual({ view: "fleet", bbox: "50,0,60,10" });
    expect(buildVslParams("lookup", applied)).toEqual({
      view: "lookup",
      imo: "9321483",
      mmsi: "211000001",
    });
    expect(buildVslParams("area", applied)).toEqual({ view: "area", bbox: "50,0,60,10" });
    expect(buildVslParams("track", applied)).toEqual({ view: "track", mmsi: "211000001" });
    expect(buildVslParams("ports", applied)).toEqual({ view: "ports", query: "Rotterdam" });
    expect(buildVslParams("routes", applied)).toEqual({ view: "routes" });
  });
});

describe("VSLPane", () => {
  it("names the missing key and draws no vessel when AISStream is not configured", () => {
    setPayload({
      status: "key_missing",
      reason:
        "AISStream is free but needs a key. Set AISSTREAM_API_KEY (free account at aisstream.io).",
      vessels: [],
      sources: [{ id: "aisstream", status: "key_missing" }],
    });
    render(<VSLPane code="VSL" />);
    expect(screen.getByRole("status").textContent).toContain("AISSTREAM_API_KEY");
    expect(screen.getByTestId("vsl-map").textContent).toBe("markers:0");
  });

  it("says the live feed is off when stored positions are shown without a key", () => {
    setPayload({
      status: "ok",
      as_of: "2026-11-29T11:58:00Z",
      vessels: [
        {
          mmsi: 211000001,
          imo: null,
          name: "EXAMPLE",
          lat: 51.9,
          lon: 4.1,
          sog: 10,
          cog: null,
          heading: null,
          speed_band: "cruise",
          moving: true,
          destination: null,
          ship_type: null,
          last_ais_utc: "2026-11-29T11:58:00Z",
          age_min: 2,
        },
      ],
      snapshot: {
        status: "key_missing",
        reason: "AISStream is free but needs a key. Set AISSTREAM_API_KEY (free account at aisstream.io).",
      },
      sources: [{ id: "aisstream", status: "key_missing" }],
    });
    render(<VSLPane code="VSL" />);
    const notice = screen.getByRole("status");
    expect(notice.textContent).toContain("Live feed off");
    expect(notice.textContent).toContain("AISSTREAM_API_KEY");
    expect(notice.textContent).toContain("stored positions");
  });

  it("shows the fleet KPIs from the payload, with null shown as an em dash", () => {
    setPayload({
      status: "ok",
      vessels: [],
      kpis: { loaded: 3, in_region: null, moving: 1, moving_known: 2, avg_speed_kn: null },
      sources: [{ id: "aisstream", status: "ok" }],
    });
    render(<VSLPane code="VSL" />);
    const kpis = screen.getByLabelText("Fleet summary");
    expect(kpis.textContent).toContain("Loaded");
    expect(kpis.textContent).toContain("3");
    expect(kpis.textContent).toContain("1 of 2");
    expect(kpis.textContent).toContain("—");
  });

  it("validates a lookup before any request is made", () => {
    setPayload(undefined);
    render(<VSLPane code="VSL" />);
    fireEvent.click(screen.getByRole("button", { name: "IMO / MMSI" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(screen.getByRole("alert").textContent).toMatch(
      /at least one 7-digit IMO or 9-digit MMSI/,
    );
    expect(lastParams).toEqual({ view: "lookup", imo: "", mmsi: "" });
  });

  it("refuses a lookup over the per-kind limit before any request, and names the count", () => {
    setPayload(undefined);
    render(<VSLPane code="VSL" />);
    fireEvent.click(screen.getByRole("button", { name: "IMO / MMSI" }));
    const many = Array.from({ length: 51 }, (_, i) => String(9000000 + i)).join(", ");
    fireEvent.change(screen.getByLabelText("IMO numbers"), { target: { value: many } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(screen.getByRole("alert").textContent).toContain("Up to 50 IMO numbers per lookup; you entered 51.");
    expect(lastParams).toEqual({ view: "lookup", imo: "", mmsi: "" });
  });

  it("names the IMO numbers the server did not look up", () => {
    setPayload({
      status: "ok",
      not_found: [],
      not_looked_up: ["9000050"],
      vessels: [],
      sources: [],
    } as unknown as VslPayload);
    render(<VSLPane code="VSL" />);
    fireEvent.click(screen.getByRole("button", { name: "IMO / MMSI" }));
    expect(screen.getByText(/Not looked up \(over the 50-per-kind limit\): 9000050/)).toBeTruthy();
  });

  it("applies a port query after a pause while typing, and not for text under three characters", () => {
    vi.useFakeTimers();
    try {
      setPayload(undefined);
      render(<VSLPane code="VSL" />);
      fireEvent.click(screen.getByRole("button", { name: "Ports" }));
      const input = screen.getByLabelText("Port or place");
      fireEvent.change(input, { target: { value: "Ro" } });
      act(() => {
        vi.advanceTimersByTime(2000);
      });
      expect(lastParams).toEqual({ view: "ports", query: "" });
      fireEvent.change(input, { target: { value: "Rotterdam" } });
      act(() => {
        vi.advanceTimersByTime(300);
      });
      expect(lastParams).toEqual({ view: "ports", query: "" });
      act(() => {
        vi.advanceTimersByTime(400);
      });
      expect(lastParams).toEqual({ view: "ports", query: "Rotterdam" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("submits an area box to the backend once it is valid", () => {
    setPayload(undefined);
    render(<VSLPane code="VSL" />);
    fireEvent.click(screen.getByRole("button", { name: "Area" }));
    fireEvent.change(screen.getByLabelText("Bounding box"), {
      target: { value: "50,0,60,10" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(lastParams).toEqual({ view: "area", bbox: "50,0,60,10" });
  });

  it("has no manual refresh control: data updates through the live policy", () => {
    setPayload({ status: "empty", vessels: [] });
    render(<VSLPane code="VSL" />);
    expect(screen.queryByRole("button", { name: /refresh/i })).toBeNull();
  });

  it("binds the four area corners to the same box and sends the joined value on apply", () => {
    setPayload(undefined);
    render(<VSLPane code="VSL" />);
    fireEvent.click(screen.getByRole("button", { name: "Area" }));
    fireEvent.change(screen.getByLabelText("Lat min"), { target: { value: "50" } });
    fireEvent.change(screen.getByLabelText("Lon min"), { target: { value: "0" } });
    fireEvent.change(screen.getByLabelText("Lat max"), { target: { value: "60" } });
    fireEvent.change(screen.getByLabelText("Lon max"), { target: { value: "10" } });
    expect((screen.getByLabelText("Bounding box") as HTMLInputElement).value).toBe("50,0,60,10");
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(lastParams).toEqual({ view: "area", bbox: "50,0,60,10" });
  });

  it("converts a drawn circle to its containing box and states that the box is searched", () => {
    setPayload(undefined);
    render(<VSLPane code="VSL" />);
    fireEvent.click(screen.getByRole("button", { name: "Area" }));
    fireEvent.change(screen.getByLabelText("Circle centre latitude"), { target: { value: "0" } });
    fireEvent.change(screen.getByLabelText("Circle centre longitude"), { target: { value: "0" } });
    fireEvent.change(screen.getByLabelText("Circle radius in km"), { target: { value: "111.32" } });
    fireEvent.click(screen.getByRole("button", { name: "Use circle as box" }));
    // 111.32 km is about 1.00112 degrees of arc; the box is rounded outwards to 4 decimals so it contains the circle.
    expect((screen.getByLabelText("Bounding box") as HTMLInputElement).value).toBe(
      "-1.0012,-1.0012,1.0012,1.0012",
    );
    expect(screen.getByText(/vessels just outside the circle can be/)).toBeInTheDocument();
  });

  it("names the circle problem instead of filling the box when the radius is out of range", () => {
    setPayload(undefined);
    render(<VSLPane code="VSL" />);
    fireEvent.click(screen.getByRole("button", { name: "Area" }));
    fireEvent.change(screen.getByLabelText("Circle centre latitude"), { target: { value: "0" } });
    fireEvent.change(screen.getByLabelText("Circle centre longitude"), { target: { value: "0" } });
    fireEvent.change(screen.getByLabelText("Circle radius in km"), { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: "Use circle as box" }));
    expect(screen.getByRole("alert").textContent).toMatch(/above 0/);
    expect((screen.getByLabelText("Bounding box") as HTMLInputElement).value).toBe("");
  });

  it("states the store window and the cache age for an area result", () => {
    setPayload({
      status: "ok",
      as_of: "2026-11-29T11:58:00Z",
      vessels: [],
      total: 0,
      store_window: { hours: 2, from_utc: "2026-11-29T10:00:00Z", to_utc: "2026-11-29T12:00:00Z" },
      cache: { newest_stored_utc: "2026-11-29T11:55:00Z", age_min: 3 },
      sources: [{ id: "local_store", status: "ok", count: 0 }],
    });
    render(<VSLPane code="VSL" />);
    fireEvent.click(screen.getByRole("button", { name: "Area" }));
    expect(screen.getByText(/store window last 2 h/)).toBeInTheDocument();
    expect(screen.getByText(/cache age 3 min/)).toBeInTheDocument();
  });

  it("shows destination pins on the routes map and a row action that selects a vessel", () => {
    setPayload({
      status: "ok",
      as_of: "2026-11-29T11:58:00Z",
      vessels: [
        {
          mmsi: 211000001,
          imo: 9321483,
          name: "EXAMPLE TANKER",
          lat: 51.95,
          lon: 4.2,
          sog: 12.4,
          cog: null,
          heading: null,
          speed_band: "cruise",
          moving: true,
          destination: "ROTTERDAM",
          ship_type: 80,
          last_ais_utc: "2026-11-29T11:55:00Z",
          age_min: 3,
        },
      ],
      routes: [
        {
          destination: "ROTTERDAM",
          vessels: 1,
          moving: 1,
          avg_speed_kn: 12.4,
          progress: null,
          destination_port: { name: "Rotterdam", locode: "NLRTM", lat: 51.916667, lon: 4.5 },
          first_mmsi: 211000001,
        },
      ],
      sources: [{ id: "local_store", status: "ok", count: 1 }],
    });
    render(<VSLPane code="VSL" />);
    fireEvent.click(screen.getByRole("button", { name: "Routes" }));
    expect(screen.getByTestId("vsl-map").textContent).toBe("markers:2");
    const grid = screen.getByRole("table", { name: "Routes by destination" });
    expect(grid.textContent).toContain("Rotterdam (NLRTM)");
    expect(grid.textContent).toContain("—");
    fireEvent.click(
      screen.getByRole("button", { name: "Select a vessel bound for ROTTERDAM" }),
    );
    expect(screen.getByLabelText("Selected vessel").textContent).toContain("EXAMPLE TANKER");
  });

  it("selects the port row when its map pin is picked, and keeps the vessel selection for destination pins", () => {
    setPayload({
      status: "ok",
      ports: [
        { name: "Rotterdam", display_name: "Rotterdam, NL (NLRTM)", lat: 51.9, lon: 4.5, locode: "NLRTM", country: "NL" },
        { name: "Hamburg", display_name: "Hamburg, DE (DEHAM)", lat: 53.5, lon: 10.0, locode: "DEHAM", country: "DE" },
      ],
      sources: [{ id: "unlocode", status: "ok", count: 2 }],
    });
    render(<VSLPane code="VSL" />);
    fireEvent.click(screen.getByRole("button", { name: "Ports" }));
    expect(screen.queryByLabelText("Selected port")).toBeNull();
    fireEvent.click(screen.getByTestId("pick-last-marker"));
    expect(screen.getByLabelText("Selected port").textContent).toContain("Hamburg");
  });

  it("renders a route row without a position as an em dash action, never a vessel", () => {
    setPayload({
      status: "ok",
      vessels: [],
      routes: [
        {
          destination: "SINGAPORE",
          vessels: 2,
          moving: 0,
          avg_speed_kn: null,
          progress: null,
          destination_port: null,
          first_mmsi: null,
        },
      ],
      sources: [{ id: "local_store", status: "ok", count: 1 }],
    });
    render(<VSLPane code="VSL" />);
    fireEvent.click(screen.getByRole("button", { name: "Routes" }));
    expect(screen.queryByRole("button", { name: /Select a vessel bound for SINGAPORE/ })).toBeNull();
  });
});

describe("VSL selected vessel static data", () => {
  const vessel = {
    mmsi: 211000001,
    imo: 9321483,
    name: "EXAMPLE TANKER",
    lat: 51.9,
    lon: 4.1,
    sog: 10,
    cog: null,
    heading: null,
    speed_band: "cruise",
    moving: true,
    destination: "ROTTERDAM",
    ship_type: 80,
    last_ais_utc: "2026-11-29T11:58:00Z",
    age_min: 2,
    static_updated: "2026-11-29T11:30:00Z",
    static_age_min: 30,
  };

  it("shows how long ago the static data of the selected vessel was cached", () => {
    setPayload({
      status: "ok",
      vessels: [vessel],
      kpis: { loaded: 1, in_region: null, moving: 1, moving_known: 1, avg_speed_kn: 10 },
      sources: [{ id: "local_store", status: "ok" }],
    } as unknown as VslPayload);
    render(<VSLPane code="VSL" />);
    fireEvent.click(screen.getByText("EXAMPLE TANKER"));
    const detail = screen.getByLabelText("Selected vessel");
    expect(detail.textContent).toContain("Static data cached 30 min ago");
  });

  it("shows a dash rather than a guess when the static time is unknown", () => {
    setPayload({
      status: "ok",
      vessels: [{ ...vessel, static_updated: null, static_age_min: null }],
      kpis: { loaded: 1, in_region: null, moving: 1, moving_known: 1, avg_speed_kn: 10 },
      sources: [{ id: "local_store", status: "ok" }],
    } as unknown as VslPayload);
    render(<VSLPane code="VSL" />);
    fireEvent.click(screen.getByText("EXAMPLE TANKER"));
    expect(screen.getByLabelText("Selected vessel").textContent).toContain("Static data cached —");
  });

  it("shows the reported AIS destination of the selected vessel, and a dash when none is reported", () => {
    setPayload({
      status: "ok",
      vessels: [{ ...vessel, destination: "ROTTERDAM" }],
      kpis: { loaded: 1, in_region: null, moving: 1, moving_known: 1, avg_speed_kn: 10 },
      sources: [{ id: "local_store", status: "ok" }],
    } as unknown as VslPayload);
    render(<VSLPane code="VSL" />);
    fireEvent.click(screen.getByText("EXAMPLE TANKER"));
    expect(screen.getByLabelText("Selected vessel").textContent).toContain("Reported destination ROTTERDAM.");
  });

  it("does not invent a destination when AIS reports none", () => {
    setPayload({
      status: "ok",
      vessels: [{ ...vessel, destination: null }],
      kpis: { loaded: 1, in_region: null, moving: 1, moving_known: 1, avg_speed_kn: 10 },
      sources: [{ id: "local_store", status: "ok" }],
    } as unknown as VslPayload);
    render(<VSLPane code="VSL" />);
    fireEvent.click(screen.getByText("EXAMPLE TANKER"));
    expect(screen.getByLabelText("Selected vessel").textContent).toContain("Reported destination —.");
  });
});

const ROUTE_VESSEL = (mmsi: number, destination: string, lat: number, lon: number) => ({
  mmsi,
  imo: null,
  name: `SHIP ${mmsi}`,
  lat,
  lon,
  sog: 10,
  cog: null,
  heading: null,
  speed_band: "cruise" as const,
  moving: true,
  destination,
  ship_type: null,
  last_ais_utc: "2026-11-29T11:55:00Z",
  age_min: 3,
});

describe("VSL drawn areas, exact circles, track and routes on the map", () => {
  it("a rectangle drawn on the map is searched at once", () => {
    setPayload(undefined);
    render(<VSLPane code="VSL" />);
    fireEvent.click(screen.getByRole("button", { name: "Area" }));
    fireEvent.click(screen.getByRole("button", { name: "Draw rectangle" }));
    expect(screen.getByRole("button", { name: "Draw rectangle" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByTestId("map-draw")).toHaveTextContent("draw:rect");
    fireEvent.click(screen.getByTestId("emit-rect"));
    expect(lastParams).toEqual({ view: "area", bbox: "50,0,60,10" });
    expect((screen.getByLabelText("Bounding box") as HTMLInputElement).value).toBe("50,0,60,10");
    expect(screen.getByTestId("map-shape")).toHaveTextContent("shape:rect");
  });

  it("a circle drawn on the map is searched exactly, not as its containing box", () => {
    setPayload(undefined);
    render(<VSLPane code="VSL" />);
    fireEvent.click(screen.getByRole("button", { name: "Area" }));
    fireEvent.click(screen.getByRole("button", { name: "Draw circle" }));
    fireEvent.click(screen.getByTestId("emit-circle"));
    expect(lastParams).toMatchObject({ view: "area", circle: "51.9,4.1,8.5" });
    expect(String(lastParams?.bbox)).toMatch(/^51\./);
    expect(screen.getByTestId("map-shape")).toHaveTextContent("shape:circle");
  });

  it("a drawn circle over 1000 km names the limit and searches nothing", () => {
    setPayload(undefined);
    render(<VSLPane code="VSL" />);
    fireEvent.click(screen.getByRole("button", { name: "Area" }));
    fireEvent.click(screen.getByRole("button", { name: "Draw circle" }));
    fireEvent.click(screen.getByTestId("emit-big-circle"));
    expect(screen.getByRole("alert").textContent).toMatch(/at most 1000 km/);
    expect(lastParams).toEqual({ view: "area", bbox: "" });
  });

  it("the exact circle button searches the typed circle with the circle parameter", () => {
    setPayload(undefined);
    render(<VSLPane code="VSL" />);
    fireEvent.click(screen.getByRole("button", { name: "Area" }));
    fireEvent.click(screen.getByText("Use a circle instead"));
    fireEvent.change(screen.getByLabelText("Circle centre latitude"), { target: { value: "51.9" } });
    fireEvent.change(screen.getByLabelText("Circle centre longitude"), { target: { value: "4.1" } });
    fireEvent.change(screen.getByLabelText("Circle radius in km"), { target: { value: "8.5" } });
    fireEvent.click(screen.getByRole("button", { name: "Search exact circle" }));
    expect(lastParams).toMatchObject({ view: "area", circle: "51.9,4.1,8.5" });
  });

  it("editing the box afterwards drops the exact circle", () => {
    setPayload(undefined);
    render(<VSLPane code="VSL" />);
    fireEvent.click(screen.getByRole("button", { name: "Area" }));
    fireEvent.click(screen.getByRole("button", { name: "Draw circle" }));
    fireEvent.click(screen.getByTestId("emit-circle"));
    fireEvent.change(screen.getByLabelText("Bounding box"), { target: { value: "50,0,60,10" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(lastParams).toEqual({ view: "area", bbox: "50,0,60,10" });
  });

  it("the selected track is drawn as one polyline in the track view", () => {
    setPayload({
      status: "ok",
      as_of: "2026-11-29T11:58:00Z",
      points: [
        { ts: "2026-11-29T11:00:00Z", lat: 51.9, lon: 4.1, sog: 1, cog: null, heading: null, speed_band: "slow" as const },
        { ts: "2026-11-29T11:10:00Z", lat: 51.95, lon: 4.2, sog: 2, cog: null, heading: null, speed_band: "slow" as const },
      ],
      sources: [{ id: "local_store", status: "ok", count: 2 }],
    });
    render(<VSLPane code="VSL" />);
    fireEvent.click(screen.getByRole("button", { name: "Track" }));
    expect(screen.getByTestId("map-trail")).toHaveTextContent("trail:2");
  });

  it("clicking a route row limits the map to that destination and clicking again shows all", () => {
    setPayload({
      status: "ok",
      as_of: "2026-11-29T11:58:00Z",
      vessels: [ROUTE_VESSEL(211000001, "ROTTERDAM", 51.95, 4.2), ROUTE_VESSEL(538000002, "SINGAPORE", 1.2, 103.8)],
      routes: [
        {
          destination: "ROTTERDAM",
          vessels: 1,
          moving: 1,
          avg_speed_kn: 10,
          progress: null,
          destination_port: { name: "Rotterdam", locode: "NLRTM", lat: 51.9, lon: 4.5 },
          first_mmsi: 211000001,
        },
        {
          destination: "SINGAPORE",
          vessels: 1,
          moving: 1,
          avg_speed_kn: 10,
          progress: null,
          destination_port: { name: "Singapore", locode: "SGSIN", lat: 1.26, lon: 103.8 },
          first_mmsi: 538000002,
        },
      ],
      sources: [{ id: "local_store", status: "ok", count: 2 }],
    });
    render(<VSLPane code="VSL" />);
    fireEvent.click(screen.getByRole("button", { name: "Routes" }));
    expect(screen.getByTestId("vsl-map")).toHaveTextContent("markers:4");
    fireEvent.click(screen.getByText("ROTTERDAM"));
    expect(screen.getByTestId("vsl-map")).toHaveTextContent("markers:2");
    expect(screen.getByRole("status")).toHaveTextContent("The map shows the 1 vessel(s) self-reported as bound for ROTTERDAM.");
    fireEvent.click(screen.getByRole("button", { name: "Show all routes" }));
    expect(screen.getByTestId("vsl-map")).toHaveTextContent("markers:4");
  });
});

describe("VSL truncation notice on the routes and fleet views", () => {
  it("the routes table says when the store held more vessels than the cap", () => {
    setPayload({
      status: "ok",
      as_of: "2026-11-29T11:58:00Z",
      vessels: [ROUTE_VESSEL(211000001, "ROTTERDAM", 51.95, 4.2)],
      routes: [
        {
          destination: "ROTTERDAM",
          vessels: 1,
          moving: 1,
          avg_speed_kn: 10,
          progress: null,
          destination_port: null,
          first_mmsi: 211000001,
        },
      ],
      truncated: true,
      cap: 2000,
      sources: [{ id: "local_store", status: "ok", count: 1 }],
    });
    render(<VSLPane code="VSL" />);
    fireEvent.click(screen.getByRole("button", { name: "Routes" }));
    expect(screen.getByTestId("vsl-cap-notice")).toHaveTextContent(
      "The local store holds more than 2000 vessels. Counts and the routes table cover only the newest 2000.",
    );
  });

  it("a complete routes result shows no truncation notice", () => {
    setPayload({
      status: "ok",
      as_of: "2026-11-29T11:58:00Z",
      vessels: [ROUTE_VESSEL(211000001, "ROTTERDAM", 51.95, 4.2)],
      routes: [],
      truncated: false,
      cap: 2000,
      sources: [{ id: "local_store", status: "ok", count: 1 }],
    });
    render(<VSLPane code="VSL" />);
    fireEvent.click(screen.getByRole("button", { name: "Routes" }));
    expect(screen.queryByTestId("vsl-cap-notice")).toBeNull();
  });
});
