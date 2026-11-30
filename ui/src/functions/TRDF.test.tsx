/**
 * TRDF pane — honesty, state and export tests.
 *
 * Pins: provider and empty states name the reason and never show numbers;
 * a missing flow is a dash, not zero; year, reporter and commodity controls
 * drive the request params; CSV export carries raw USD values with a
 * provenance line; the chord model keeps partner-to-partner flows null.
 *
 * `useFunction` is mocked so each test drives one payload shape.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  TRDFPane,
  balanceRibbonColor,
  balanceTone,
  buildChordModel,
  chordPairRibbonColor,
  buildTrdfPartnerCsv,
  fetchedAtLabel,
  ratioPct,
  usdMillions,
  type TrdfPartner,
  type TrdfPayload,
} from "./TRDF";
import * as exportModule from "@/viz/export";
import * as gridCsv from "@/design-system/grid-csv";

interface MockState {
  state: "idle" | "loading" | "ok" | "error" | "refreshing";
  data?: { data?: TrdfPayload; warnings?: string[]; sources?: string[] };
  error?: Error | null;
  params?: Record<string, unknown>;
}

const mock: MockState = { state: "idle", data: undefined, error: null, params: undefined };
const refetchSpy = vi.fn();

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { params?: Record<string, unknown> }) => {
    mock.params = args.params;
    return { state: mock.state, data: mock.data, error: mock.error, refetch: refetchSpy };
  },
}));

vi.mock("@/viz/export", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz/export")>();
  return {
    ...actual,
    downloadCsv: vi.fn(() => true),
    downloadCanvasPng: vi.fn(() => true),
  };
});

vi.mock("@/design-system/grid-csv", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/design-system/grid-csv")>();
  return { ...actual, downloadGridCsv: vi.fn(() => true) };
});

/** Data lines of a partner CSV (provenance comments and the header removed). */
function csvDataLines(csv: string): string[] {
  const lines = csv.trimEnd().split("\n");
  const headerAt = lines.findIndex((line) => !line.startsWith("#"));
  return lines.slice(headerAt + 1);
}

const PARTNERS: TrdfPartner[] = [
  {
    partner_code: 156,
    partner: "China",
    iso3: "CHN",
    exports_usd: 30_000_000,
    imports_usd: 60_000_000,
    total_usd: 90_000_000,
    balance_usd: -30_000_000,
    share: 0.3,
    yoy: 0.2,
    prior_total_usd: 75_000_000,
  },
  {
    partner_code: 4,
    partner: "Afghanistan",
    iso3: "AFG",
    exports_usd: 10_000_000,
    imports_usd: 5_000_000,
    total_usd: 15_000_000,
    balance_usd: 5_000_000,
    share: 0.05,
    yoy: null,
    prior_total_usd: null,
  },
  {
    partner_code: 276,
    partner: "Germany",
    iso3: "DEU",
    exports_usd: 20_000_000,
    imports_usd: null,
    total_usd: null,
    balance_usd: null,
    share: null,
    yoy: null,
    prior_total_usd: 40_000_000,
  },
];

function okPayload(overrides: Partial<TrdfPayload> = {}): TrdfPayload {
  return {
    status: "ok",
    reason: null,
    source: "UN Comtrade public preview (keyless)",
    as_of: "2023",
    reporter: { code: 842, iso3: "USA", name: "USA" },
    year: 2023,
    prior_year: 2022,
    flow: "both",
    commodity: "TOTAL",
    commodity_name: null,
    top_n: 15,
    partner_count: 3,
    partners: PARTNERS,
    totals: {
      exports_usd: 100_000_000,
      imports_usd: 200_000_000,
      total_usd: 300_000_000,
      balance_usd: -100_000_000,
      prior_total_usd: 270_000_000,
    },
    commodities: [
      {
        code: "84",
        name: "Machinery",
        exports_usd: 5_000_000,
        imports_usd: 9_000_000,
        total_usd: 14_000_000,
      },
      {
        code: "01",
        name: "Live animals",
        exports_usd: 1_000_000,
        imports_usd: null,
        total_usd: null,
      },
    ],
    commodity_status: "ok",
    yoy_status: "ok",
    cached: false,
    ...overrides,
  };
}

function setPayload(payload: TrdfPayload, state: MockState["state"] = "ok") {
  mock.state = state;
  mock.data = {
    data: payload,
    warnings: [],
    sources: payload.status === "ok" ? ["un_comtrade:preview"] : [],
  };
  mock.error = null;
}

beforeEach(() => {
  localStorage.clear();
  refetchSpy.mockClear();
  vi.mocked(exportModule.downloadCsv).mockClear();
  vi.mocked(gridCsv.downloadGridCsv).mockClear();
  mock.params = undefined;
});

afterEach(() => {
  cleanup();
});

describe("TRDF helpers", () => {
  it("formats US dollars as millions and gaps as a dash", () => {
    expect(usdMillions(1_500_000)).toBe("1.5");
    expect(usdMillions(-30_000_000)).toBe("-30.0");
    expect(usdMillions(null)).toBe("—");
    expect(usdMillions(undefined)).toBe("—");
  });

  it("formats a ratio as a signed percentage and a gap as a dash", () => {
    expect(ratioPct(0.2)).toMatch(/\+?20/);
    expect(ratioPct(null)).toBe("—");
  });

  it("keeps partner-to-partner cells null and drops the flow the selection excludes", () => {
    const both = buildChordModel("USA", PARTNERS, "both");
    expect(both.labels).toEqual(["USA", "China", "Afghanistan", "Germany"]);
    expect(both.matrix[0][1]).toBe(30_000_000);
    expect(both.matrix[1][0]).toBe(60_000_000);
    expect(both.matrix[1][2]).toBeNull();
    expect(both.codes[0]).toBeNull();

    const exportsOnly = buildChordModel("USA", PARTNERS, "exports");
    expect(exportsOnly.matrix[0][1]).toBe(30_000_000);
    expect(exportsOnly.matrix[1][0]).toBeNull();
  });

  it("caps the chord at the requested partner count", () => {
    const model = buildChordModel("USA", PARTNERS, "both", 2);
    expect(model.labels).toHaveLength(3);
  });

  it("reads the balance tone from the two reported directions and leaves a missing side as a gap", () => {
    expect(balanceTone({ exports_usd: 30, imports_usd: 10 })).toBe("exports");
    expect(balanceTone({ exports_usd: 10, imports_usd: 30 })).toBe("imports");
    expect(balanceTone({ exports_usd: 20, imports_usd: 20 })).toBe("balanced");
    expect(balanceTone({ exports_usd: null, imports_usd: 20 })).toBeNull();
    expect(balanceTone({ exports_usd: 20, imports_usd: undefined })).toBeNull();
    expect(balanceTone({ exports_usd: Number.NaN, imports_usd: 1 })).toBeNull();
  });
});

describe("TRDF pane states", () => {
  it("names the provider and the reason when UN Comtrade is unavailable, with no numbers", () => {
    setPayload(
      {
        status: "provider_unavailable",
        reason: "UN Comtrade did not answer: comtrade rate limited (HTTP 429).",
        partners: [],
        reporter: { code: 842, iso3: "USA", name: "USA" },
        year: 2023,
      },
      "ok",
    );
    render(<TRDFPane code="TRDF" />);
    expect(screen.getByText("UN Comtrade is unavailable")).toBeTruthy();
    expect(screen.getByText(/rate limited \(HTTP 429\)/)).toBeTruthy();
    expect(screen.queryByText("Partners")).toBeNull();
  });

  it("explains an empty year instead of inventing zeros", () => {
    setPayload(
      {
        status: "no_data",
        reason:
          "UN Comtrade has no total trade rows for USA in 2026. The year may not be published yet.",
        partners: [],
        year: 2026,
      },
      "ok",
    );
    render(<TRDFPane code="TRDF" />);
    expect(screen.getByText("No trade rows for this selection")).toBeTruthy();
    expect(screen.getByText(/may not be published yet/)).toBeTruthy();
  });

  it("shows a loading state without a stale table", () => {
    setPayload(okPayload(), "loading");
    mock.data = undefined;
    const { container } = render(<TRDFPane code="TRDF" />);
    expect(container.querySelector("table")).toBeNull();
  });

  it("states the source and data year in the footer", () => {
    setPayload(okPayload());
    render(<TRDFPane code="TRDF" />);
    expect(screen.getAllByText(/UN Comtrade public preview/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/data year 2023/).length).toBeGreaterThan(0);
  });

  it("shows the fetch time from the backend in the footer", () => {
    setPayload(okPayload({ fetched_at: "2026-11-29T05:12:40+00:00" }));
    render(<TRDFPane code="TRDF" />);
    expect(screen.getAllByText("2026-11-29 05:12 UTC").length).toBeGreaterThan(0);
  });

  it("labels the commodity totals as chapter totals, not world totals", () => {
    setPayload(okPayload({ commodity: "27", commodity_name: "Mineral fuels" }));
    render(<TRDFPane code="TRDF" />);
    fireEvent.click(screen.getByRole("tab", { name: "Partners" }));
    expect(screen.getByText(/HS 27 exports/)).toBeTruthy();
    expect(screen.queryByText(/World exports/)).toBeNull();
  });
});

describe("fetchedAtLabel", () => {
  it("formats a valid ISO stamp in UTC and returns null for gaps", () => {
    expect(fetchedAtLabel("2026-11-29T05:12:40+00:00")).toBe("2026-11-29 05:12 UTC");
    expect(fetchedAtLabel(null)).toBeNull();
    expect(fetchedAtLabel("not a date")).toBeNull();
  });
});

describe("TRDF partner table", () => {
  it("renders gaps as a dash and balance in US$ millions", () => {
    setPayload(okPayload());
    render(<TRDFPane code="TRDF" />);
    fireEvent.click(screen.getByRole("tab", { name: "Partners" }));
    const table = screen.getByRole("table", { name: /Trade partners of USA in 2023/ });
    const germanyRow = Array.from(table.querySelectorAll("tbody tr")).find((tr) =>
      tr.textContent?.includes("Germany"),
    );
    expect(germanyRow).toBeTruthy();
    const cells = Array.from(germanyRow!.querySelectorAll("td")).map((td) =>
      td.textContent?.trim(),
    );
    expect(cells).toContain("20.0");
    expect(cells.filter((c) => c === "—").length).toBeGreaterThanOrEqual(3);
    expect(cells).not.toContain("0.0");
  });

  it("states the unavailable prior year instead of showing an invented change", () => {
    setPayload(okPayload({ yoy_status: "unavailable" }));
    render(<TRDFPane code="TRDF" />);
    expect(screen.getByText(/Year-on-year change is unavailable for 2022/)).toBeTruthy();
  });

  it("exports raw USD values with a provenance line", () => {
    setPayload(okPayload());
    render(<TRDFPane code="TRDF" />);
    fireEvent.click(screen.getByRole("button", { name: /Download 3 partners as CSV/ }));
    const call = vi.mocked(gridCsv.downloadGridCsv).mock.calls[0];
    expect(call).toBeTruthy();
    const [filename, csv] = call;
    expect(filename).toMatch(/^trdf-usa-2023-both-total.*.csv$/);
    const lines = csv.split("\n");
    expect(lines[0]).toBe("# source: UN Comtrade public preview (keyless)");
    expect(lines[1]).toBe("# as_of: 2023");
    expect(lines.some((line) => line.startsWith("# note: US dollars as reported"))).toBe(true);
    const header = lines.find((line) => line.startsWith("partner_code,"));
    expect(header).toContain("exports_usd");
    const rows = csvDataLines(csv).map((line) => line.split(","));
    expect(rows[0][3]).toBe("30000000");
    expect(rows[2][4]).toBe("");
  });

  it("disables the CSV button when there are no rows to export", () => {
    setPayload(okPayload({ status: "no_data", partners: [] }), "ok");
    render(<TRDFPane code="TRDF" />);
    const csv = screen.getByRole("button", {
      name: /Download 0 partners as CSV/,
    }) as HTMLButtonElement;
    expect(csv.disabled).toBe(true);
  });
});

describe("TRDF controls", () => {
  it("steps the year back and sends it as the request param", () => {
    setPayload(okPayload());
    render(<TRDFPane code="TRDF" />);
    fireEvent.click(screen.getByRole("button", { name: /Previous year, 2022/ }));
    expect(mock.params?.year).toBe(2022);
  });

  it("sends a reporter chosen in the shared country picker", () => {
    setPayload(okPayload());
    render(<TRDFPane code="TRDF" />);
    const select = screen.getByLabelText("REPORTER") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "DEU" } });
    expect(mock.params?.reporter).toBe("DEU");
    expect(localStorage.getItem("showme.trdf.reporter")).toBe("DEU");
  });

  it("sends a commodity chapter typed in the form", () => {
    setPayload(okPayload());
    render(<TRDFPane code="TRDF" />);
    const input = screen.getByLabelText("HS") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "84" } });
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    expect(mock.params?.commodity).toBe("84");
  });

  it("sends the chosen flow and partner count", () => {
    setPayload(okPayload());
    render(<TRDFPane code="TRDF" />);
    fireEvent.click(screen.getByRole("button", { name: "Exports" }));
    expect(mock.params?.flow).toBe("exports");
    fireEvent.change(screen.getByLabelText("Number of partners"), {
      target: { value: "25" },
    });
    expect(mock.params?.top_n).toBe(25);
  });
});

describe("TRDF commodities", () => {
  it("says the chapter breakdown is unavailable when the provider failed", () => {
    setPayload(okPayload({ commodity_status: "unavailable", commodities: [] }));
    render(<TRDFPane code="TRDF" />);
    fireEvent.click(screen.getByRole("tab", { name: "Commodities" }));
    expect(screen.getByText(/HS chapter breakdown is unavailable/)).toBeTruthy();
  });
});

function partnerOrder(): string[] {
  const table = screen.getByRole("table", { name: /Trade partners of USA in 2023/ });
  return Array.from(table.querySelectorAll("tbody tr")).map(
    (tr) => ["China", "Afghanistan", "Germany"].find((name) => tr.textContent?.includes(name)) ?? "?",
  );
}

describe("TRDF partner ordering and show-all", () => {
  it("orders by total by default, with a gap last", () => {
    setPayload(okPayload());
    render(<TRDFPane code="TRDF" />);
    fireEvent.click(screen.getByRole("tab", { name: "Partners" }));
    expect(partnerOrder()).toEqual(["China", "Afghanistan", "Germany"]);
    expect((screen.getByLabelText("Order partners by") as HTMLSelectElement).value).toBe("total");
  });

  it("re-orders the table from the ORDER select and sends nothing to the backend", () => {
    setPayload(okPayload());
    render(<TRDFPane code="TRDF" />);
    fireEvent.click(screen.getByRole("tab", { name: "Partners" }));
    fireEvent.change(screen.getByLabelText("Order partners by"), { target: { value: "exports" } });
    expect(partnerOrder()).toEqual(["China", "Germany", "Afghanistan"]);
    expect(mock.params?.flow).toBe("both");
  });

  it("orders balance by sign by default and by size when the magnitude option is on", () => {
    setPayload(okPayload());
    render(<TRDFPane code="TRDF" />);
    fireEvent.click(screen.getByRole("tab", { name: "Partners" }));
    fireEvent.change(screen.getByLabelText("Order partners by"), { target: { value: "balance" } });
    expect(partnerOrder()).toEqual(["Afghanistan", "China", "Germany"]);
    const magnitude = screen.getByRole("checkbox", { name: /Balance by size/ }) as HTMLInputElement;
    expect(magnitude.disabled).toBe(false);
    fireEvent.click(magnitude);
    expect(partnerOrder()).toEqual(["China", "Afghanistan", "Germany"]);
  });

  it("disables the magnitude option unless the table is ordered by balance", () => {
    setPayload(okPayload());
    render(<TRDFPane code="TRDF" />);
    fireEvent.click(screen.getByRole("tab", { name: "Partners" }));
    const magnitude = screen.getByRole("checkbox", { name: /Balance by size/ }) as HTMLInputElement;
    expect(magnitude.disabled).toBe(true);
  });

  it("clicking the active column header reverses the order", () => {
    setPayload(okPayload());
    render(<TRDFPane code="TRDF" />);
    fireEvent.click(screen.getByRole("tab", { name: "Partners" }));
    const header = screen.getByRole("columnheader", { name: /Total \$M/ });
    fireEvent.click(header);
    expect(partnerOrder()).toEqual(["Afghanistan", "China", "Germany"]);
    expect(header.getAttribute("aria-sort")).toBe("ascending");
  });

  it("the CSV follows the grid order", () => {
    setPayload(okPayload());
    render(<TRDFPane code="TRDF" />);
    fireEvent.click(screen.getByRole("tab", { name: "Partners" }));
    fireEvent.change(screen.getByLabelText("Order partners by"), { target: { value: "exports" } });
    fireEvent.click(screen.getByRole("button", { name: /Download 3 partners as CSV/ }));
    const csv = vi.mocked(gridCsv.downloadGridCsv).mock.calls[0][1];
    expect(csvDataLines(csv).map((line) => line.split(",")[0])).toEqual(["156", "276", "4"]);
  });

  it("offers All for TOP, sends the all-partners ceiling and says so", () => {
    setPayload(okPayload({ top_n: 300 }));
    render(<TRDFPane code="TRDF" />);
    fireEvent.click(screen.getByRole("tab", { name: "Partners" }));
    fireEvent.change(screen.getByLabelText("Number of partners"), { target: { value: "300" } });
    expect(mock.params?.top_n).toBe(300);
    expect(screen.getByText("Showing all 3 partners")).toBeTruthy();
  });

  it("names the top-N cap when a limited number is shown", () => {
    setPayload(okPayload());
    render(<TRDFPane code="TRDF" />);
    fireEvent.click(screen.getByRole("tab", { name: "Partners" }));
    expect(screen.getByText("Showing top 3 of 3 partners")).toBeTruthy();
  });

  it("does not call a capped All list complete", () => {
    setPayload(okPayload({ top_n: 300, partner_count: 500 }));
    render(<TRDFPane code="TRDF" />);
    fireEvent.click(screen.getByRole("tab", { name: "Partners" }));
    expect(screen.getByText("Showing top 3 of 500 partners")).toBeTruthy();
    expect(screen.queryByText(/Showing all/)).toBeNull();
  });

  it("a restored partner-name order starts A to Z, not Z to A", () => {
    localStorage.setItem("showme.trdf.order", "partner");
    setPayload(okPayload());
    render(<TRDFPane code="TRDF" />);
    fireEvent.click(screen.getByRole("tab", { name: "Partners" }));
    expect((screen.getByLabelText("Order partners by") as HTMLSelectElement).value).toBe("partner");
    expect(partnerOrder()).toEqual(["Afghanistan", "China", "Germany"]);
  });
});

describe("TRDF WITS tariffs", () => {
  const WITS_OK = {
    status: "ok" as const,
    reason: null,
    source: "World Bank WITS tariffs (keyless)",
    indicator_name: "MFN simple average tariff (%)",
    rows: [{ partner_iso3: "DEU", tariff_pct: 3.1 }],
  };

  it("shows the tariff beside the chord, with a dash where WITS has no value", () => {
    const partners = PARTNERS.map((p) => ({ ...p, tariff_pct: p.iso3 === "DEU" ? 3.1 : null }));
    setPayload(okPayload({ wits: WITS_OK, partners }));
    render(<TRDFPane code="TRDF" />);
    expect(screen.getByTestId("trdf-wits")).toBeTruthy();
    expect(screen.getByRole("table", { name: /WITS partner tariffs for/ })).toBeTruthy();
    expect(screen.getByText("3.1%")).toBeTruthy();
    expect(screen.getByText(/Missing tariffs are dashes/)).toBeTruthy();
  });

  it("draws the chord once in the flows view, beside the tariff panel", () => {
    setPayload(okPayload({ wits: WITS_OK }));
    render(<TRDFPane code="TRDF" />);
    expect(screen.getAllByTestId("trdf-chord")).toHaveLength(1);
    const flows = screen.getByTestId("trdf-flows");
    expect(flows.contains(screen.getByTestId("trdf-wits"))).toBe(true);
  });

  it("names the reason and keeps trade values when WITS is unavailable", () => {
    setPayload(okPayload({ wits: { status: "provider_unavailable", reason: "WITS HTTP 503" } }));
    render(<TRDFPane code="TRDF" />);
    expect(screen.getByText(/WITS tariffs unavailable: WITS HTTP 503/)).toBeTruthy();
    expect(screen.queryByRole("table", { name: /WITS partner tariffs/ })).toBeNull();
    expect(screen.getByTestId("trdf-flows")).toBeTruthy();
  });

  it("says no partner matched when WITS answers without a usable row, instead of a column of dashes", () => {
    setPayload(
      okPayload({
        wits: {
          status: "no_data",
          reason: "WITS rows for USA did not match any ranked partner by ISO3 code.",
          rows: [],
        },
      }),
    );
    render(<TRDFPane code="TRDF" />);
    expect(screen.getByText(/did not match any ranked partner by ISO3 code/)).toBeTruthy();
    expect(screen.queryByRole("table", { name: /WITS partner tariffs/ })).toBeNull();
  });

  it("says the tariffs were not requested when the payload carries none", () => {
    setPayload(okPayload({ wits: null }));
    render(<TRDFPane code="TRDF" />);
    expect(screen.getByText(/Tariff rates were not requested/)).toBeTruthy();
  });
});

describe("buildTrdfPartnerCsv", () => {
  it("writes provenance comments, then the header and rows in the order given", () => {
    const csv = buildTrdfPartnerCsv(PARTNERS, {
      source: "UN Comtrade public preview (keyless)",
      asOf: "2023",
      note: "US dollars as reported",
      exportedAt: new Date("2024-01-02T03:04:05.000Z"),
    });
    const lines = csv.split("\n");
    expect(lines[0]).toBe("# source: UN Comtrade public preview (keyless)");
    expect(lines[1]).toBe("# as_of: 2023");
    expect(lines[2]).toBe("# note: US dollars as reported");
    expect(lines[3]).toBe("# exported: 2024-01-02T03:04:05.000Z");
    expect(lines[4].startsWith("partner_code,partner,iso3,exports_usd")).toBe(true);
    expect(lines[5].split(",")[0]).toBe(String(PARTNERS[0].partner_code));
  });

  it("leaves gaps as empty cells and quotes names that contain commas", () => {
    const csv = buildTrdfPartnerCsv(
      [{ partner_code: 9, partner: "Korea, Rep.", iso3: null, exports_usd: null, imports_usd: 5, total_usd: null, balance_usd: null, share: null, yoy: null, prior_total_usd: null }],
      { source: "s", asOf: null, note: "n" },
    );
    const lines = csv.split("\n");
    expect(lines.some((line) => line.startsWith("# as_of"))).toBe(false);
    expect(lines[4]).toBe("9,\"Korea, Rep.\",,,5,,,,,");
  });
});

describe("balanceRibbonColor", () => {
  it("colours a ribbon by the reporter's balance with the partner", () => {
    expect(balanceRibbonColor({ exports_usd: 30, imports_usd: 10 })).toBe("var(--positive)");
    expect(balanceRibbonColor({ exports_usd: 10, imports_usd: 30 })).toBe("var(--negative)");
  });

  it("keeps the default colour when balanced or when a side is missing", () => {
    expect(balanceRibbonColor({ exports_usd: 20, imports_usd: 20 })).toBeNull();
    expect(balanceRibbonColor({ exports_usd: null, imports_usd: 20 })).toBeNull();
  });
});

describe("chordPairRibbonColor", () => {
  const partner = (code: number, exports_usd: number | null, imports_usd: number | null) =>
    ({ partner_code: code, partner: "P" + code, exports_usd, imports_usd }) as unknown as Parameters<typeof chordPairRibbonColor>[1][number];
  const partners = [partner(826, 30, 10), partner(156, 5, 40), partner(276, null, 8)];
  const codes = [null, 826, 156, 276];

  it("colours both ribbons of a reporter-partner pair by that partner's balance", () => {
    expect(chordPairRibbonColor(codes, partners, 0, 1)).toBe("var(--positive)");
    expect(chordPairRibbonColor(codes, partners, 1, 0)).toBe("var(--positive)");
    expect(chordPairRibbonColor(codes, partners, 0, 2)).toBe("var(--negative)");
    expect(chordPairRibbonColor(codes, partners, 2, 0)).toBe("var(--negative)");
  });

  it("leaves the default colour for a missing side, a self ribbon and partner-to-partner ribbons", () => {
    expect(chordPairRibbonColor(codes, partners, 0, 3)).toBeNull();
    expect(chordPairRibbonColor(codes, partners, 0, 0)).toBeNull();
    expect(chordPairRibbonColor(codes, partners, 1, 2)).toBeNull();
  });
});
