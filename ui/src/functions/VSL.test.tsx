/**
 * VSL pane — render contract: honest key-missing state, KPIs from the payload, view-specific params,
 * validation before a request, and no refresh control.
 *
 * useFunction and WorldMap are replaced so each test drives one branch (the canvas map is not
 * available in jsdom).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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
    WorldMap: (props: { markers?: { id: string }[]; testId?: string }) => (
      <div data-testid={props.testId ?? "map"}>markers:{props.markers?.length ?? 0}</div>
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
});
