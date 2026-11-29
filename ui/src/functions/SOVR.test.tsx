/**
 * SOVR pane — render contract and honesty tests.
 *
 * useFunction is mocked. The chart kit (TimeSeriesChart, WorldMap) is stubbed so
 * jsdom needs no canvas; the stubs expose the props the pane sets (series count,
 * hidden series, map scale). Pinned here: gaps are dashes, the CDS column is
 * always n/a, ratings absence is explained, the map and history views switch, and
 * there is no manual refresh control.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SOVRPane } from "./SOVR";

interface MockState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data: unknown };
  error?: Error | null;
}

const mock: MockState = { state: "idle" };

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: mock.state,
    data: mock.data,
    error: mock.error ?? null,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  const React = await import("react");
  return {
    ...actual,
    TimeSeriesChart: (props: { series: { hidden?: boolean }[] }) =>
      React.createElement("div", {
        "data-testid": "ts-chart",
        "data-series": String(props.series.length),
        "data-hidden": String(props.series.filter((s) => s.hidden).length),
      }),
    WorldMap: (props: {
      scale?: string;
      valueLabel?: string;
      values?: Record<string, number | null>;
    }) =>
      React.createElement("div", {
        "data-testid": "sovr-map",
        "data-scale": props.scale ?? "",
        "data-label": props.valueLabel ?? "",
        "data-count": String(Object.keys(props.values ?? {}).length),
      }),
  };
});

function setState(state: MockState["state"], data?: unknown, error: Error | null = null) {
  mock.state = state;
  mock.data = data === undefined ? undefined : { data };
  mock.error = error;
}

const COUNTRIES = [
  {
    iso3: "USA",
    name: "United States",
    yield_10y_pct: 4.2,
    yield_as_of: "2026-09-01",
    yield_source: "FRED IRLTLT01USM156N (OECD long-term rate, monthly)",
    yield_gap_reason: null,
    spreads_bp: { DEU: 160, USA: null, JPN: 280, CHN: null },
    rating: { sp: "AA+", moodys: "Aaa", fitch: "AA+", dbrs: null },
    cds_bp: null,
    cds_status: "unavailable",
  },
  {
    iso3: "DEU",
    name: "Germany",
    yield_10y_pct: 2.6,
    yield_as_of: "2026-09-01",
    yield_source: "FRED IRLTLT01DEM156N (OECD long-term rate, monthly)",
    yield_gap_reason: null,
    spreads_bp: { DEU: null, USA: -160, JPN: 120, CHN: null },
    rating: { sp: "AAA", moodys: "Aaa", fitch: "AAA", dbrs: "AAA" },
    cds_bp: null,
    cds_status: "unavailable",
  },
  {
    iso3: "TUR",
    name: "Turkey",
    yield_10y_pct: null,
    yield_as_of: null,
    yield_source: null,
    yield_gap_reason: "FRED has no observations for IRLTLT01TRM156N",
    spreads_bp: { DEU: null, USA: null, JPN: null, CHN: null },
    rating: null,
    cds_bp: null,
    cds_status: "unavailable",
  },
];

const PAYLOAD = {
  status: "partial",
  reason: "2 of 3 countries have a yield; the others show a gap with the reason.",
  source: "FRED OECD 10Y yields · ECB euro-area AAA · Wikipedia sovereign ratings",
  as_of: "2026-09-01",
  fetched_at: "2026-11-29T10:00:00+00:00",
  countries: COUNTRIES,
  benchmarks: [
    {
      iso3: "DEU",
      name: "Germany",
      yield_10y_pct: 2.6,
      as_of: "2026-09-01",
      gap_reason: null,
    },
    {
      iso3: "USA",
      name: "United States",
      yield_10y_pct: 4.2,
      as_of: "2026-09-01",
      gap_reason: null,
    },
    {
      iso3: "JPN",
      name: "Japan",
      yield_10y_pct: 1.4,
      as_of: "2026-09-01",
      gap_reason: null,
    },
    {
      iso3: "CHN",
      name: "China",
      yield_10y_pct: null,
      as_of: null,
      gap_reason: "FRED has no observations for IRLTLT01CNM156N",
    },
    {
      iso3: "EA-AAA",
      name: "Euro area AAA curve (ECB)",
      yield_10y_pct: 2.9,
      as_of: "2026-09-29",
      gap_reason: null,
    },
  ],
  history: [
    {
      iso3: "USA",
      name: "United States",
      points: [
        { t: 1756684800000, v: 4.1 },
        { t: 1759276800000, v: 4.2 },
      ],
    },
    {
      iso3: "DEU",
      name: "Germany",
      points: [
        { t: 1756684800000, v: 2.5 },
        { t: 1759276800000, v: 2.6 },
      ],
    },
  ],
  ratings: {
    status: "ok",
    reason: null,
    page: "List of sovereign credit ratings",
    revision_id: 1234567,
    retrieved: "2026-11-29",
    license: "Wikipedia text, CC BY-SA 4.0",
  },
  cds: { status: "unavailable", reason: "No free, licensable CDS quote feed is wired." },
};

beforeEach(() => {
  mock.state = "idle";
  mock.data = undefined;
  mock.error = null;
});

afterEach(() => {
  cleanup();
});

describe("SOVR pane — yields and spreads", () => {
  it("renders yields, spreads in basis points and agency grades", () => {
    setState("ok", PAYLOAD);
    render(<SOVRPane code="SOVR" />);
    expect(screen.getByText("United States")).toBeTruthy();
    expect(screen.getAllByText("4.20%").length).toBeGreaterThan(0);
    expect(screen.getByText("+160")).toBeTruthy();
    expect(screen.getByText("-160")).toBeTruthy();
    expect(screen.getAllByText("AAA").length).toBeGreaterThan(0);
  });

  it("shows a gap as a dash and never as zero", () => {
    setState("ok", PAYLOAD);
    render(<SOVRPane code="SOVR" />);
    const row = screen.getByText("Turkey").closest("tr");
    expect(row).toBeTruthy();
    const cells = row?.querySelectorAll("td") ?? [];
    expect(Array.from(cells).map((c) => c.textContent)).toContain("—");
    expect(screen.queryByText("0.00%")).toBeNull();
    expect(screen.queryByText("+0")).toBeNull();
  });

  it("marks CDS as unavailable and says so in a note", () => {
    setState("ok", PAYLOAD);
    render(<SOVRPane code="SOVR" />);
    expect(screen.getAllByText("n/a").length).toBeGreaterThan(0);
    expect(screen.getByText(/CDS: unavailable/)).toBeTruthy();
    expect(screen.getByText(/No free, licensable CDS quote feed/)).toBeTruthy();
  });

  it("shows the benchmark KPI ribbon with gaps and the ECB curve", () => {
    setState("ok", PAYLOAD);
    render(<SOVRPane code="SOVR" />);
    expect(screen.getByText("Euro AAA 10Y")).toBeTruthy();
    expect(screen.getByText("Germany 10Y")).toBeTruthy();
    expect(screen.getByText("FRED has no observations for IRLTLT01CNM156N")).toBeTruthy();
  });

  it("states the ratings revision and the source in the footer", () => {
    setState("ok", PAYLOAD);
    render(<SOVRPane code="SOVR" />);
    expect(screen.getByText("rev 1234567")).toBeTruthy();
    expect(screen.getByText(/revision 1234567/)).toBeTruthy();
  });

  it("explains missing agency ratings and points to SRSK", () => {
    setState("ok", {
      ...PAYLOAD,
      countries: COUNTRIES.map((c) => ({ ...c, rating: null })),
      ratings: {
        status: "unavailable",
        reason: "The ratings page could not be read (HTTP 500).",
      },
    });
    render(<SOVRPane code="SOVR" />);
    expect(screen.getByText(/Agency ratings are not shown/)).toBeTruthy();
    expect(screen.getByText(/SRSK/)).toBeTruthy();
  });
});

describe("SOVR pane — states", () => {
  it("shows the provider reason and no rows when no yield could be read", () => {
    setState("ok", {
      status: "provider_unavailable",
      reason:
        "No 10Y yield could be read for the selected countries (FRED has no observations).",
      countries: [],
      benchmarks: [],
      history: [],
      ratings: { status: "not_requested" },
    });
    render(<SOVRPane code="SOVR" />);
    expect(screen.getByText("Yields unavailable")).toBeTruthy();
    expect(screen.getByText(/No 10Y yield could be read/)).toBeTruthy();
    expect(screen.queryByText("United States")).toBeNull();
  });

  it("states when the live overlay is off", () => {
    setState("ok", {
      status: "not_requested",
      reason: "Live overlay is off.",
      countries: [],
      benchmarks: [],
      history: [],
    });
    render(<SOVRPane code="SOVR" />);
    expect(screen.getByText("Live data off")).toBeTruthy();
  });

  it("shows no manual refresh control", () => {
    setState("ok", PAYLOAD);
    render(<SOVRPane code="SOVR" />);
    expect(screen.queryByRole("button", { name: /refresh/i })).toBeNull();
  });
});

describe("SOVR pane — map and history", () => {
  it("maps 10Y yields by default and switches to spreads against a benchmark", () => {
    setState("ok", PAYLOAD);
    render(<SOVRPane code="SOVR" />);
    fireEvent.click(screen.getByRole("tab", { name: "Map" }));
    const map = screen.getByTestId("sovr-map");
    expect(map.getAttribute("data-scale")).toBe("sequential");
    expect(map.getAttribute("data-label")).toBe("10Y yield");
    fireEvent.click(screen.getByRole("button", { name: "vs Germany" }));
    const spreadMap = screen.getByTestId("sovr-map");
    expect(spreadMap.getAttribute("data-scale")).toBe("diverging");
    expect(spreadMap.getAttribute("data-label")).toBe("Spread vs Germany");
  });

  it("plots the monthly history and lets a country be hidden with its chip", () => {
    setState("ok", PAYLOAD);
    render(<SOVRPane code="SOVR" />);
    fireEvent.click(screen.getByRole("tab", { name: "History" }));
    expect(screen.getByTestId("ts-chart").getAttribute("data-series")).toBe("2");
    expect(screen.getByTestId("ts-chart").getAttribute("data-hidden")).toBe("0");
    fireEvent.click(screen.getByRole("button", { name: "DEU" }));
    expect(screen.getByTestId("ts-chart").getAttribute("data-hidden")).toBe("1");
  });
});
