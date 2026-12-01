/**
 * GEO pane — render contract, honest states, linked selection and filter snapshot.
 *
 * useFunction, WorldMap, BarChart and the CSV download are replaced so each test
 * drives one branch deterministically (the canvas kit is not available in jsdom).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { GEOPane } from "./GEO";
import { GEO_AUTO_REFRESH_MS } from "./geo-model";
import { downloadCsv } from "@/viz";

interface MockState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?:
    | { data?: unknown; warnings?: string[]; sources?: string[]; fetched_at?: string }
    | undefined;
  error?: Error | null;
}

const mock: MockState = { state: "idle", data: undefined, error: null };
const refetchSpy = vi.hoisted(() => vi.fn());
let lastArgs: {
  code: string;
  params?: Record<string, unknown>;
  autoRefreshMs?: number | false;
} | null = null;

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: {
    code: string;
    params?: Record<string, unknown>;
    autoRefreshMs?: number | false;
  }) => {
    lastArgs = args;
    return {
      state: mock.state,
      data: mock.data,
      error: mock.error ?? undefined,
      refetch: refetchSpy,
    };
  },
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  return {
    ...actual,
    downloadCsv: vi.fn(() => true),
    WorldMap: (props: {
      markers?: { id: string; label: string }[];
      onSelectMarker?: (id: string) => void;
      values?: Record<string, number>;
    }) => (
      <div
        data-testid="geo-map-stub"
        data-shaded={Object.keys(props.values ?? {}).join(",")}
      >
        {(props.markers ?? []).map((m) => (
          <button key={m.id} type="button" onClick={() => props.onSelectMarker?.(m.id)}>
            pin:{m.label}
          </button>
        ))}
      </div>
    ),
    BarChart: () => <div data-testid="geo-spark-stub" />,
  };
});

const payloadOk = {
  status: "ok",
  as_of: "2026-11-20T10:05:00+00:00",
  window: "7d",
  kpis: {
    events: 2,
    geocoded_events: 1,
    geocoded_share: 0.5,
    country_level_events: 1,
    countries: 1,
    locations: 1,
    categories: [{ category: "diplomacy", label: "Diplomacy", count: 2 }],
  },
  events: [
    {
      id: "ev1",
      title: "Ceasefire talks in Ankara stall",
      category: "diplomacy",
      summary: "Delegates left the table.",
      countries: ["TR"],
      country_names: ["Turkey"],
      when_utc: "2026-11-20T09:00:00+00:00",
      undated: false,
      lat: 39.9,
      lon: 32.8,
      precision: "point",
      impact: "medium",
      fatalities: null,
      url: "https://news.example/a",
      publisher: "news.example",
      source: "gdelt",
    },
    {
      id: "ev2",
      title: "Missile strike reported near Kyiv",
      category: "conflict",
      summary: null,
      countries: ["UA"],
      country_names: ["Ukraine"],
      when_utc: null,
      undated: true,
      lat: null,
      lon: null,
      precision: "country",
      impact: "high",
      fatalities: null,
      url: null,
      publisher: null,
      source: "gdelt",
    },
  ],
  events_total: 2,
  locations: [
    {
      id: "L1",
      name: "Istanbul",
      lat: 41.01,
      lon: 28.97,
      count: 9,
      url: "https://news.example/geo",
      precision: "point",
      source: "gdelt_geo",
      category: "conflict",
      event_type: "Fight",
      mentions: 31,
      goldstein: -9.5,
      tone: -6.25,
      when_utc: "2026-11-20T09:45:00+00:00",
    },
  ],
  hotspots: [
    {
      iso2: "TR",
      name: "Turkey",
      count: 1,
      undated: 0,
      bucket: "day",
      sparkline: [{ t: "2026-11-20", count: 1 }],
    },
    {
      iso2: "UA",
      name: "Ukraine",
      count: 1,
      undated: 1,
      bucket: "day",
      sparkline: [{ t: "2026-11-20", count: 0 }],
    },
  ],
  sources: [
    { id: "gdelt_doc", status: "ok", count: 2, reason: null },
    { id: "gdelt_geo", status: "ok", count: 1, reason: null },
    { id: "acled", status: "key_missing", count: null, reason: "Set SHOWME_ACLED_KEY" },
  ],
  acled: {
    status: "key_missing",
    reason: "ACLED is optional. Set SHOWME_ACLED_KEY and SHOWME_ACLED_EMAIL.",
  },
  notes: [],
  methodology: "GEO reports three upstreams separately.",
};

function setMock(next: MockState) {
  mock.state = next.state;
  mock.data = next.data;
  mock.error = next.error ?? null;
}

beforeEach(() => {
  lastArgs = null;
  localStorage.clear();
  vi.mocked(downloadCsv).mockClear();
  refetchSpy.mockClear();
  setMock({
    state: "ok",
    data: {
      data: payloadOk,
      warnings: [],
      sources: ["gdelt_doc"],
      fetched_at: "2026-11-20T10:05:00+00:00",
    },
  });
});

afterEach(() => {
  cleanup();
});

describe("GEOPane load states", () => {
  it("renders the KPI tiles with a geocoded share and no fake zero for missing values", () => {
    render(<GEOPane code="GEO" />);
    const kpis = screen.getByRole("region", { name: "Event statistics" });
    expect(within(kpis).getByText("50%")).toBeTruthy();
    expect(kpis.textContent).toContain("Events");
    expect(kpis.textContent).toContain("2");
  });

  it("shows a null geocoded share as a dash", () => {
    setMock({
      state: "ok",
      data: {
        data: {
          ...payloadOk,
          kpis: { ...payloadOk.kpis, geocoded_share: null, events: 0 },
          events: [],
          locations: [],
          hotspots: [],
          status: "empty",
        },
      },
    });
    render(<GEOPane code="GEO" />);
    const kpis = screen.getByRole("region", { name: "Event statistics" });
    expect(within(kpis).getByText("—")).toBeTruthy();
  });

  it("names a missing ACLED key on the Sources tab, not as data", () => {
    render(<GEOPane code="GEO" />);
    fireEvent.click(screen.getByRole("button", { name: "Sources" }));
    expect(screen.getByText("ACLED coded events: key missing")).toBeTruthy();
    expect(screen.getByText(/SHOWME_ACLED_KEY and SHOWME_ACLED_EMAIL/)).toBeTruthy();
  });

  it("shows an honest empty state when every upstream is unavailable and draws no map", () => {
    setMock({
      state: "ok",
      data: {
        data: {
          status: "provider_unavailable",
          next_actions: ["GDELT is rate limited or unreachable; retry in a few minutes."],
          events: [],
          locations: [],
          hotspots: [],
          kpis: null,
          sources: [
            { id: "gdelt_doc", status: "error", count: null, reason: "GDELT HTTP 429" },
          ],
        },
      },
    });
    render(<GEOPane code="GEO" />);
    expect(screen.getByText("No geopolitical feed answered")).toBeTruthy();
    expect(screen.queryByTestId("geo-map-stub")).toBeNull();
    expect(screen.getByText(/rate limited or unreachable/)).toBeTruthy();
  });

  it("shows the filter error reason for an input_error response", () => {
    setMock({
      state: "ok",
      data: {
        data: {
          status: "input_error",
          reason: "window must be one of 24h, 7d, 30d",
          events: [],
          locations: [],
          hotspots: [],
        },
      },
    });
    render(<GEOPane code="GEO" />);
    expect(screen.getByText("Filter not accepted")).toBeTruthy();
    expect(
      screen.getAllByText(/window must be one of 24h, 7d, 30d/).length,
    ).toBeGreaterThan(0);
  });

  it("renders while loading without crashing and without any payload", () => {
    setMock({ state: "loading", data: undefined });
    render(<GEOPane code="GEO" />);
    expect(screen.getByRole("region", { name: "Event statistics" })).toBeTruthy();
  });
});

describe("GEOPane places table", () => {
  it("lists the event-export places with type, counts, scales and the top source host", () => {
    render(<GEOPane code="GEO" />);
    fireEvent.click(screen.getByRole("button", { name: "Places 1" }));
    const grid = screen.getByRole("table", { name: "Event places" });
    expect(within(grid).getByText("Istanbul")).toBeTruthy();
    expect(within(grid).getByText(/^Fight · /)).toBeTruthy();
    expect(within(grid).getByText("31")).toBeTruthy();
    expect(within(grid).getByText("-9.5")).toBeTruthy();
    expect(within(grid).getByRole("link", { name: "news.example" }).getAttribute("href")).toBe(
      "https://news.example/geo",
    );
    fireEvent.click(within(grid).getByText("Istanbul"));
    const detail = screen.getByRole("article", { name: "Selected place" });
    expect(within(detail).getByText(/9 events · mostly fight · 31 mentions/)).toBeTruthy();
  });
});

describe("GEOPane default view", () => {
  it("opens on Places when no headline rows arrived but the event export has pins", () => {
    mock.state = "ok";
    mock.data = { data: { ...payloadOk, events: [], events_total: 0 } };
    render(<GEOPane code="GEO" />);
    expect(screen.getByRole("table", { name: "Event places" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Events 0" }));
    expect(screen.getByRole("table", { name: "Geopolitical events" })).toBeTruthy();
  });
});

describe("GEOPane linked selection", () => {
  it("selects an event from the table and shows its detail with a source link", () => {
    render(<GEOPane code="GEO" />);
    const table = screen.getByRole("table", { name: "Geopolitical events" });
    fireEvent.click(within(table).getByText("Ceasefire talks in Ankara stall"));
    const detail = screen.getByRole("article", { name: "Selected event" });
    expect(within(detail).getByText("Delegates left the table.")).toBeTruthy();
    expect(
      within(detail).getByRole("link", { name: "Open source" }).getAttribute("href"),
    ).toBe("https://news.example/a");
  });

  it("selects an event from a map pin and shows the same detail", () => {
    render(<GEOPane code="GEO" />);
    fireEvent.click(
      screen.getByRole("button", { name: "pin:Ceasefire talks in Ankara stall" }),
    );
    expect(screen.getByRole("article", { name: "Selected event" })).toBeTruthy();
  });

  it("selects a country from the hotspot tab and lists its country-level evidence", () => {
    render(<GEOPane code="GEO" />);
    fireEvent.click(screen.getByRole("button", { name: "Hotspots" }));
    const grid = screen.getByRole("table", { name: "Country hotspots" });
    fireEvent.click(within(grid).getByText("Ukraine"));
    expect(screen.getByRole("article", { name: "Selected country" }).textContent).toContain(
      "1 undated",
    );
  });

  it("does not place undated events on the map", () => {
    render(<GEOPane code="GEO" />);
    expect(
      screen.queryByRole("button", { name: "pin:Missile strike reported near Kyiv" }),
    ).toBeNull();
  });
});

describe("GEOPane filters and refresh", () => {
  it("does not refetch while typing and sends the snapshot on Apply", () => {
    render(<GEOPane code="GEO" />);
    const country = screen.getByPlaceholderText("e.g. TR or Turkey");
    fireEvent.change(country, { target: { value: "Turkey" } });
    expect(lastArgs?.params?.country).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(lastArgs?.params?.country).toBe("Turkey");
    expect(lastArgs?.params?.window).toBe("7d");
    expect(lastArgs?.params?.category).toBe("all");
  });

  it("sends the window segment immediately and persists it", () => {
    render(<GEOPane code="GEO" />);
    fireEvent.click(screen.getByRole("button", { name: "30d" }));
    expect(lastArgs?.params?.window).toBe("30d");
    expect(localStorage.getItem("showme.geo.window")).toBe("30d");
  });

  it("is live by default, persists a pause and keeps the hook timer off", () => {
    render(<GEOPane code="GEO" />);
    expect(lastArgs?.autoRefreshMs).toBe(false);
    const live = screen.getByRole("checkbox", { name: "Live · every 5 min" });
    expect(live).toBeChecked();
    fireEvent.click(live);
    // The hook never gets a timer for GEO; the pane runs its own 5-minute timer.
    expect(lastArgs?.autoRefreshMs).toBe(false);
    expect(localStorage.getItem("showme.geo.autorefresh")).toBe("off");
  });

  it("exports the shown events with provenance", () => {
    render(<GEOPane code="GEO" />);
    fireEvent.click(screen.getByRole("button", { name: "CSV" }));
    expect(downloadCsv).toHaveBeenCalledTimes(1);
    const [name, header, rows, provenance] = vi.mocked(downloadCsv).mock.calls[0];
    expect(name).toBe("geo-events-7d");
    expect(header).toContain("precision");
    expect(rows).toHaveLength(2);
    expect(provenance).toMatchObject({ asOf: "2026-11-20T10:05:00+00:00" });
  });

  it("feeds the map the country shading from the hotspot counts only", () => {
    render(<GEOPane code="GEO" />);
    expect(screen.getByTestId("geo-map-stub").getAttribute("data-shaded")).toBe("TR,UA");
  });
});

describe("GEOPane refresh, shading and links", () => {
  it("refetches every 5 minutes by default and stops while paused", () => {
    vi.useFakeTimers();
    try {
      render(<GEOPane code="GEO" />);
      expect(lastArgs?.autoRefreshMs).toBe(false);
      act(() => {
        vi.advanceTimersByTime(GEO_AUTO_REFRESH_MS);
      });
      expect(refetchSpy).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole("checkbox"));
      act(() => {
        vi.advanceTimersByTime(GEO_AUTO_REFRESH_MS * 3);
      });
      expect(refetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shades every tagged country from the payload counts, not only the top of the ranking", () => {
    setMock({
      state: "ok",
      data: {
        data: { ...payloadOk, hotspots: [], country_counts: { TR: 3, FR: 9 } },
        warnings: [],
        sources: ["gdelt_doc"],
        fetched_at: "2026-11-20T10:05:00+00:00",
      },
    });
    render(<GEOPane code="GEO" />);
    const map = screen.getByTestId("geo-map-stub");
    expect(map.getAttribute("data-shaded")).toBe("TR,FR");
  });

  it("never puts a non-http link from the feed into an href", () => {
    const base = payloadOk.events[0];
    setMock({
      state: "ok",
      data: {
        data: { ...payloadOk, events: [{ ...base, url: "javascript:alert(1)" }] },
        warnings: [],
        sources: ["gdelt_doc"],
        fetched_at: "2026-11-20T10:05:00+00:00",
      },
    });
    render(<GEOPane code="GEO" />);
    const links = screen.queryAllByRole("link");
    expect(links.some((a) => (a.getAttribute("href") ?? "").startsWith("javascript:"))).toBe(false);
  });
});
