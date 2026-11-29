/**
 * IMFX pane — behaviour and honesty tests.
 *
 * `useFunction` is mocked: each call is answered from a fixture chosen by its
 * params. The viz kit's chart is replaced by a stub that reports how many
 * series it was given. Storage is cleared before each test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { IMFX } from "./IMFX";

const h = vi.hoisted(() => ({
  calls: [] as Record<string, unknown>[],
  respond: (
    _params: Record<string, unknown>,
  ): { state: string; data?: unknown; error?: unknown } => ({ state: "idle" }),
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params?: Record<string, unknown>; enabled?: boolean }) => {
    if (args.enabled === false)
      return { state: "idle", data: undefined, error: null, refetch: () => {} };
    const params = args.params ?? {};
    h.calls.push(params);
    const r = h.respond(params);
    return { state: r.state, data: r.data, error: r.error ?? null, refetch: () => {} };
  },
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    TimeSeriesChart: (props: {
      series: { id: string; points: { v: number | null }[] }[];
      source?: string | null;
    }) =>
      createElement("div", {
        "data-testid": "imfx-chart",
        "data-count": String(props.series.length),
        "data-ids": props.series.map((s) => s.id).join(","),
      }),
  };
});

const INDICATORS = [
  {
    code: "NGDP_RPCH",
    label: "Real GDP growth",
    dataset: "WEO",
    unit: "Percent change",
    description: "Annual percent change of real GDP",
  },
  {
    code: "PCPIPCH",
    label: "Inflation rate, average consumer prices",
    dataset: "WEO",
    unit: null,
    description: "Average consumer prices, annual percent change",
  },
];

const COUNTRIES = [
  { iso3: "USA", name: "United States" },
  { iso3: "GBR", name: "United Kingdom" },
  { iso3: "DEU", name: "Germany" },
  { iso3: "FRA", name: "France" },
];

function dataPayload(params: Record<string, unknown>) {
  const indicator = String(params.indicator);
  const wanted = String(params.countries).split(",").filter(Boolean);
  const table: Record<
    string,
    { name: string; obs: { date: string; value: number | null }[] }
  > = {
    USA: {
      name: "United States",
      obs: [
        { date: "2021-01-01", value: 5.9 },
        { date: "2022-01-01", value: 1.9 },
        { date: "2024-01-01", value: 2.8 },
      ],
    },
    GBR: {
      name: "United Kingdom",
      obs: [
        { date: "2021-01-01", value: 8.7 },
        { date: "2023-01-01", value: 0.4 },
      ],
    },
    DEU: { name: "Germany", obs: [] },
    FRA: { name: "France", obs: [{ date: "2022-01-01", value: 2.6 }] },
  };
  const countries = wanted.map((iso3) => {
    const entry = table[iso3] ?? { name: iso3, obs: [] };
    const present = entry.obs.filter((o) => o.value != null);
    const latest = present.length ? present[present.length - 1] : null;
    return {
      iso3,
      name: entry.name,
      observations: entry.obs,
      has_values: present.length > 0,
      dropped_rows: 0,
      latest,
      state: present.length ? "ok" : "empty",
    };
  });
  return {
    data_state: "ok",
    reason: null,
    indicator: {
      code: indicator,
      label:
        indicator === "NGDP_RPCH"
          ? "Real GDP growth"
          : "Inflation rate, average consumer prices",
      unit: indicator === "NGDP_RPCH" ? "Percent change" : null,
      scale: null,
      dataset: "WEO",
    },
    series_id: indicator,
    countries,
    unit: indicator === "NGDP_RPCH" ? "Percent change" : null,
    as_of: "2024-01-01",
    source: "IMF DataMapper (imf.org)",
    source_mode: "live",
    note: "Recent years can be IMF projections; DataMapper does not mark them.",
  };
}

function respond(params: Record<string, unknown>) {
  switch (params.mode) {
    case "indicators": {
      const q = String(params.query ?? "").toLowerCase();
      const results = INDICATORS.filter((row) =>
        `${row.code} ${row.label} ${row.description}`.toLowerCase().includes(q),
      );
      return {
        state: "ok",
        data: {
          data: {
            data_state: results.length ? "ok" : "empty",
            results,
            reason: results.length ? null : `no indicator matched "${q}"`,
          },
        },
      };
    }
    case "countries":
      return { state: "ok", data: { data: { results: COUNTRIES } } };
    case "data":
      return { state: "ok", data: { data: dataPayload(params) } };
    default:
      return { state: "idle" };
  }
}

const memo = new Map<string, unknown>();

beforeEach(() => {
  localStorage.clear();
  memo.clear();
  h.calls.length = 0;
  h.respond = (params) => {
    const key = JSON.stringify(params);
    if (!memo.has(key)) memo.set(key, respond(params));
    return memo.get(key) as { state: string; data?: unknown };
  };
});

afterEach(() => {
  cleanup();
});

function dataCalls() {
  return h.calls.filter((p) => p.mode === "data");
}

describe("IMFX pane", () => {
  it("draws the chosen countries and shows a gap, not a zero, for a country without values", async () => {
    render(<IMFX code="IMFX" />);
    await waitFor(() =>
      expect(screen.getByTestId("imfx-chart")).toHaveAttribute("data-count", "2"),
    );
    expect(screen.getByTestId("imfx-chart")).toHaveAttribute("data-ids", "USA,GBR");

    const table = screen.getByRole("table", { name: "Latest IMF values by country" });
    const germanyRow = within(table)
      .getByText(/Germany \(DEU\)/)
      .closest("tr");
    expect(germanyRow).not.toBeNull();
    expect(
      within(germanyRow as HTMLElement).getByText(/no published values/),
    ).toBeInTheDocument();
    expect(within(germanyRow as HTMLElement).getAllByText("—").length).toBeGreaterThan(0);

    const usaRow = within(table)
      .getByText(/United States \(USA\)/)
      .closest("tr") as HTMLElement;
    expect(within(usaRow).getByText("2024")).toBeInTheDocument();
    expect(within(usaRow).getByText("2.8")).toBeInTheDocument();
    expect(screen.getByText("IMF DataMapper (imf.org)")).toBeInTheDocument();
    expect(screen.getByText(/Recent years can be IMF projections/)).toBeInTheDocument();
  });

  it("names the unit the catalogue states in the header and table title", async () => {
    render(<IMFX code="IMFX" />);
    await waitFor(() => expect(screen.getByTestId("imfx-chart")).toBeInTheDocument());
    expect(screen.getByText(/Real GDP growth · Percent change/)).toBeInTheDocument();
    expect(screen.getByText("(Percent change)")).toBeInTheDocument();
  });

  it("refuses a country name, asks for codes and sends no request for it", async () => {
    render(<IMFX code="IMFX" />);
    fireEvent.change(screen.getByLabelText("IMF country codes"), {
      target: { value: "United States" },
    });
    expect(
      await screen.findByText(/Not country codes: United, States/),
    ).toBeInTheDocument();
    expect(dataCalls().some((p) => String(p.countries).includes("UNITED"))).toBe(false);
  });

  it("filters the indicator list and switches to the chosen indicator", async () => {
    render(<IMFX code="IMFX" />);
    fireEvent.change(screen.getByLabelText("Filter IMF indicators"), {
      target: { value: "inflation" },
    });
    const list = await screen.findByRole("list", { name: "IMF indicators" });
    await waitFor(() =>
      expect(within(list).queryByRole("button", { name: /Real GDP growth/ })).toBeNull(),
    );
    fireEvent.click(
      within(list).getByRole("button", {
        name: "Use Inflation rate, average consumer prices (PCPIPCH)",
      }),
    );
    await waitFor(() =>
      expect(dataCalls().some((p) => p.indicator === "PCPIPCH")).toBe(true),
    );
  });

  it("explains a backwards year range and sends no request for it", async () => {
    render(<IMFX code="IMFX" />);
    fireEvent.change(screen.getByLabelText("From year"), { target: { value: "2024" } });
    fireEvent.change(screen.getByLabelText("To year"), { target: { value: "2020" } });
    expect(
      await screen.findByText("The first year is after the last year."),
    ).toBeInTheDocument();
    expect(dataCalls().some((p) => p.start_year === "2024" && p.end_year === "2020")).toBe(
      false,
    );
  });

  it("removes a country chip and keeps the others", async () => {
    render(<IMFX code="IMFX" />);
    fireEvent.click(screen.getByRole("button", { name: "Remove USA" }));
    expect(screen.getByLabelText("IMF country codes")).toHaveValue("GBR, DEU");
    await waitFor(() =>
      expect(dataCalls().some((p) => p.countries === "GBR,DEU")).toBe(true),
    );
  });
});

describe("IMFX units and scale", () => {
  it("states the DataMapper scale beside the unit", async () => {
    h.respond = (params) => {
      if (params.mode !== "data") return respond(params);
      return { state: "ok", data: { data: { ...dataPayload(params), scale: "Billions" } } };
    };
    render(<IMFX code="IMFX" />);
    await waitFor(() => expect(screen.getByTestId("imfx-chart")).toBeInTheDocument());
    expect(screen.getAllByText(/Percent change · scale Billions/).length).toBeGreaterThan(0);
  });
});
