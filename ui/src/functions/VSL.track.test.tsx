/**
 * VSL pane — selecting a fleet vessel loads and shows its recorded track (never sampled positions).
 * useFunction answers per view so the fleet request and the track request can be told apart.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { VSLPane } from "./VSL";

const FLEET_VESSEL = {
  mmsi: 273456789,
  imo: 9123456,
  name: "MV TEST CARRIER",
  lat: 51.5,
  lon: 3.2,
  sog: 12.4,
  heading: 90,
  age_min: 2,
  speed_band: "moving",
};

const TRACK_POINTS = [
  { ts: "2026-11-29T10:00:00Z", lat: 51.4, lon: 3.1, sog: 11.8 },
  { ts: "2026-11-29T10:05:00Z", lat: 51.5, lon: 3.2, sog: 12.4 },
];

const answers: Record<string, unknown> = {};

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params?: Record<string, unknown>; enabled?: boolean }) => {
    const view = String(args.params?.view ?? "fleet");
    if (args.enabled === false) {
      return { state: "idle", data: undefined, error: undefined, refetch: vi.fn() };
    }
    const payload = answers[view];
    return {
      state: payload ? "ok" : "idle",
      data: payload
        ? { data: payload, fetched_at: "2026-11-29T10:06:00Z", sources: [], warnings: [] }
        : undefined,
      error: undefined,
      refetch: vi.fn(),
    };
  },
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return {
    ...actual,
    WorldMap: (props: { markers?: { id: string }[] }) => (
      <div data-testid="vsl-map-stub" data-markers={props.markers?.length ?? 0} />
    ),
  };
});

afterEach(() => {
  cleanup();
  for (const key of Object.keys(answers)) delete answers[key];
});

describe("VSLPane selected vessel track", () => {
  it("loads the track for the selected vessel's MMSI and lists its recorded fixes", () => {
    answers.fleet = {
      view: "fleet",
      as_of: "2026-11-29T10:06:00Z",
      vessels: [FLEET_VESSEL],
      notes: [],
    };
    answers.track = {
      view: "track",
      mmsi: FLEET_VESSEL.mmsi,
      points: TRACK_POINTS,
      history_starts: "2026-11-01T00:00:00Z",
      notes: [],
    };
    render(<VSLPane code="VSL" />);
    fireEvent.click(screen.getByText("MV TEST CARRIER"));
    expect(screen.getByTestId("vsl-selected-track")).toBeTruthy();
    expect(screen.getByRole("table", { name: "Selected vessel track" })).toBeTruthy();
    expect(screen.getByText(/Recorded fixes for this vessel/)).toBeTruthy();
  });

  it("says no fixes are recorded when the track is empty, instead of inventing a track", () => {
    answers.fleet = {
      view: "fleet",
      as_of: "2026-11-29T10:06:00Z",
      vessels: [FLEET_VESSEL],
      notes: [],
    };
    answers.track = {
      view: "track",
      mmsi: FLEET_VESSEL.mmsi,
      points: [],
      history_starts: null,
      notes: [],
    };
    render(<VSLPane code="VSL" />);
    fireEvent.click(screen.getByText("MV TEST CARRIER"));
    expect(screen.getByText(/No fixes recorded for this vessel yet/)).toBeTruthy();
    expect(screen.queryByRole("table", { name: "Selected vessel track" })).toBeNull();
  });
});

describe("VSLPane track ownership", () => {
  it("never shows a previous vessel's fixes under a newly selected vessel while its track loads", () => {
    answers.fleet = {
      view: "fleet",
      as_of: "2026-11-29T10:06:00Z",
      vessels: [FLEET_VESSEL],
      notes: [],
    };
    // The track payload on hand names another vessel (the one selected before).
    answers.track = {
      view: "track",
      mmsi: 111111111,
      points: TRACK_POINTS,
      history_starts: "2026-11-01T00:00:00Z",
      notes: [],
    };
    render(<VSLPane code="VSL" />);
    fireEvent.click(screen.getByText("MV TEST CARRIER"));
    expect(screen.queryByRole("table", { name: "Selected vessel track" })).toBeNull();
    expect(screen.getByText(/Loading the recorded track for this vessel/)).toBeTruthy();
    expect(screen.getByTestId("vsl-map-stub").getAttribute("data-markers")).toBe("1");
  });
});

describe("VSL fleet map trail and source health", () => {
  it("adds the tracked vessel's recorded fixes to the map once its track is loaded", () => {
    answers.fleet = { view: "fleet", as_of: "2026-11-29T10:06:00Z", vessels: [FLEET_VESSEL], notes: [] };
    answers.track = {
      view: "track",
      mmsi: FLEET_VESSEL.mmsi,
      points: TRACK_POINTS,
      history_starts: "2026-11-01T00:00:00Z",
      notes: [],
    };
    render(<VSLPane code="VSL" />);
    expect(screen.getByTestId("vsl-map-stub").getAttribute("data-markers")).toBe("1");
    fireEvent.click(screen.getByText("MV TEST CARRIER"));
    expect(screen.getByTestId("vsl-map-stub").getAttribute("data-markers")).toBe("3");
  });

  it("states the feed, last position, record counts and credits in the footer", () => {
    answers.fleet = {
      view: "fleet",
      as_of: "2026-11-29T10:06:00Z",
      vessels: [FLEET_VESSEL],
      notes: [],
      sources: [
        { id: "aisstream", status: "ok", last_position_utc: "2026-11-29T10:05:00Z", position_age_min: 1, credits: "not_metered" },
        { id: "local_store", status: "ok", count: 1 },
      ],
      records: { positions_stored: 5, vessels_stored: 2, shown: 1, window_hours: 2 },
    };
    render(<VSLPane code="VSL" />);
    expect(screen.getByText("AISStream live")).toBeTruthy();
    expect(screen.getByText("5 positions · 2 vessels with static data stored")).toBeTruthy();
    expect(screen.getByText("not metered (free key)")).toBeTruthy();
  });
});
