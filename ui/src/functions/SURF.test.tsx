/**
 * SURF pane — render-contract and data-honesty tests.
 *
 * Pins: the catalogue groups surfaces and shows the honest tier (NO FEED with
 * the feed named); selecting a computed surface requests exactly that surface;
 * an unavailable payload shows the reason and no values; a CSV surface without
 * an import says so; gaps are counted, never drawn as zero; deep links open the
 * owning pane. useFunction and palette-actions are mocked; no network.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

const { byKey, calls, openFunctionTarget } = vi.hoisted(() => ({
  byKey: {} as Record<string, { state: string; data?: unknown; error?: Error | null }>,
  calls: [] as Array<Record<string, unknown> | undefined>,
  openFunctionTarget: vi.fn(),
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: {
    code: string;
    params?: Record<string, unknown>;
    enabled?: boolean;
  }) => {
    calls.push(args.params);
    if (args.enabled === false)
      return { state: "idle", data: undefined, error: null, refetch: vi.fn() };
    const key = String(args.params?.surface ?? "catalogue");
    const hit = byKey[key] ?? { state: "idle", data: undefined, error: null };
    return { ...hit, refetch: vi.fn() };
  },
}));

vi.mock("@/lib/palette-actions", () => ({
  openFunctionTarget,
}));

import { SURFPane } from "./SURF";

const CATALOGUE = {
  status: "ok",
  surfaces: [
    {
      id: "oas",
      title: "Corporate OAS (rating x date)",
      category: "Credit",
      description: "OAS by rating.",
      views: ["3d", "heat", "lines", "table"],
      tier: "live",
      source: "FRED BAML OAS (keyless)",
      function: "SURF",
      needs: null,
    },
    {
      id: "cds_curve",
      title: "CDS spread curve",
      category: "Credit",
      description: "Not served.",
      views: [],
      tier: "unavailable",
      source: null,
      function: null,
      needs: "Licensed CDS quote feed",
    },
    {
      id: "gc3d",
      title: "Yield curve surface",
      category: "Rates",
      description: "Treasuries.",
      views: ["3d", "heat"],
      tier: "live",
      source: "FRED",
      function: "GC3D",
      needs: null,
    },
    {
      id: "custom_csv",
      title: "Your CSV surface",
      category: "Custom",
      description: "Imported.",
      views: ["3d", "heat", "lines", "table"],
      tier: "user",
      source: "USER CSV",
      function: "SURF",
      needs: "A CSV file",
    },
    {
      id: "stress_pnl",
      title: "Scenario P&L",
      category: "Risk",
      description: "Stress.",
      views: ["heat", "table"],
      tier: "computed",
      source: "Yahoo",
      function: "SURF",
      needs: "Your positions",
    },
  ],
  groups: [],
  counts: {},
};

const OAS_OK = {
  status: "ok",
  surface: "oas",
  title: "Corporate OAS by rating (bp)",
  unit: "bp",
  surface_grid: {
    x: [0, 1],
    y: [0, 1],
    x_labels: ["2026-01-02", "2026-01-05"],
    y_labels: ["AAA", "AA"],
    z: [
      [80, 85],
      [null, null],
    ],
  },
  missing: ["AA"],
  lineage: {
    sources: ["fred"],
    source_label: "FRED ICE BofA OAS (keyless)",
    as_of: "2026-01-05",
    fetch_log: [{ source: "fred", target: "BAMLC0A1CAAA", ok: true, rows: 2, ms: 12 }],
  },
  summary: { source_mode: "fred", as_of: "2026-01-05", points: 2, cells: 4 },
  methodology: "FRED OAS converted to basis points.",
};

beforeEach(() => {
  window.localStorage.clear();
  calls.length = 0;
  openFunctionTarget.mockClear();
  for (const k of Object.keys(byKey)) delete byKey[k];
  byKey.catalogue = { state: "ok", data: { data: CATALOGUE }, error: null };
});

afterEach(() => {
  cleanup();
});

describe("SURF catalogue", () => {
  it("lists surfaces grouped by category with their honest tier", () => {
    render(<SURFPane code="SURF" />);
    expect(screen.getByRole("region", { name: "Credit surfaces" })).toBeTruthy();
    expect(screen.getByTestId("surf-card-oas")).toBeTruthy();
    const cds = screen.getByTestId("surf-card-cds_curve");
    expect(within(cds).getByText("NO FEED")).toBeTruthy();
    expect(within(cds).getByText(/Needs: Licensed CDS quote feed/)).toBeTruthy();
  });

  it("offers the user's CSV, not a feed, for a licensed-only surface", () => {
    // cds_curve has no keyless feed, but its columns can be imported from a user file (USER CSV).
    render(<SURFPane code="SURF" />);
    const cds = screen.getByTestId("surf-card-cds_curve");
    const button = within(cds).getByRole("button", {
      name: "Import your CSV",
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(within(cds).queryByRole("button", { name: "No feed" })).toBeNull();
  });

  it("disables the action for an unavailable surface that has no CSV schema", () => {
    byKey.catalogue = {
      state: "ok",
      data: {
        data: {
          ...CATALOGUE,
          surfaces: [
            {
              id: "pca_extra",
              title: "Unschemed licensed surface",
              category: "Risk",
              description: "No CSV columns.",
              views: [],
              tier: "unavailable",
              source: null,
              function: null,
              needs: "Licensed feed",
            },
          ],
        },
      },
      error: null,
    };
    render(<SURFPane code="SURF" />);
    const card = screen.getByTestId("surf-card-pca_extra");
    const button = within(card).getByRole("button", { name: "No feed" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });

  it("filters by category through the segmented tabs", () => {
    render(<SURFPane code="SURF" />);
    fireEvent.click(screen.getByRole("tab", { name: /Risk/ }));
    expect(screen.queryByTestId("surf-card-oas")).toBeNull();
    expect(screen.getByTestId("surf-card-stress_pnl")).toBeTruthy();
  });

  it("opens the owning pane for a surface another function draws", () => {
    render(<SURFPane code="SURF" />);
    fireEvent.click(screen.getByRole("button", { name: "Open GC3D" }));
    expect(openFunctionTarget).toHaveBeenCalledWith("GC3D");
  });

  it("shows an honest empty state when the catalogue call fails", () => {
    byKey.catalogue = { state: "error", data: undefined, error: new Error("backend down") };
    render(<SURFPane code="SURF" />);
    expect(screen.getByText("Catalogue unavailable")).toBeTruthy();
    expect(screen.getByText("backend down")).toBeTruthy();
  });
});

describe("selecting a computed surface", () => {
  it("requests exactly that surface and renders its source and gap count", () => {
    byKey.oas = { state: "ok", data: { data: OAS_OK, sources: ["fred"], elapsed_ms: 40 } };
    localStorage.setItem("showme.surf.surface", "oas");
    render(<SURFPane code="SURF" />);
    const surfaceCall = calls.filter((c) => c?.surface === "oas");
    expect(surfaceCall.length).toBeGreaterThan(0);
    expect(screen.getByTestId("surf-view")).toBeTruthy();
    expect(screen.getByText(/2 of 4 cells observed/)).toBeTruthy();
    expect(screen.getByText(/Gaps, not zeros: AA/)).toBeTruthy();
  });

  it("shows the backend reason and draws nothing when the provider is down", () => {
    byKey.oas = {
      state: "ok",
      data: {
        data: {
          status: "provider_unavailable",
          reason: "FRED returned no OAS observations.",
          surface: "oas",
          surface_grid: null,
          missing: [],
        },
      },
    };
    localStorage.setItem("showme.surf.surface", "oas");
    render(<SURFPane code="SURF" />);
    expect(screen.getByText("FRED returned no OAS observations.")).toBeTruthy();
    expect(screen.queryByTestId("surf-view")).toBeNull();
  });

  it("names a missing CSV rather than drawing a placeholder surface", () => {
    localStorage.setItem("showme.surf.surface", "custom_csv");
    render(<SURFPane code="SURF" />);
    expect(screen.getByText("No CSV imported")).toBeTruthy();
    expect(screen.queryByTestId("surf-view")).toBeNull();
  });

  it("asks for positions for stress P&L and passes them as a param", () => {
    byKey.stress_pnl = {
      state: "ok",
      data: {
        data: {
          status: "input_error",
          reason: "Enter positions as SYMBOL:VALUE pairs.",
          surface: "stress_pnl",
        },
      },
    };
    localStorage.setItem("showme.surf.surface", "stress_pnl");
    render(<SURFPane code="SURF" />);
    expect(screen.getByLabelText("Positions")).toBeTruthy();
    expect(screen.getByText(/Enter positions as SYMBOL:VALUE pairs/)).toBeTruthy();
  });
});

describe("inspector", () => {
  it("is closed by default and shows the exact raw payload when opened", () => {
    byKey.oas = { state: "ok", data: { data: OAS_OK, sources: ["fred"] } };
    localStorage.setItem("showme.surf.surface", "oas");
    render(<SURFPane code="SURF" />);
    expect(screen.queryByLabelText("Inspector")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Inspector" }));
    fireEvent.click(screen.getByRole("tab", { name: "Raw JSON" }));
    const raw = screen.getByTestId("surf-raw");
    expect(raw.textContent).toContain('"surface_grid"');
    expect(raw.textContent).not.toContain("NaN");
  });

  it("lists the fetch log in the Log tab", () => {
    byKey.oas = { state: "ok", data: { data: OAS_OK, sources: ["fred"] } };
    localStorage.setItem("showme.surf.surface", "oas");
    render(<SURFPane code="SURF" />);
    fireEvent.click(screen.getByRole("button", { name: "Inspector" }));
    fireEvent.click(screen.getByRole("tab", { name: "Log" }));
    expect(screen.getByTestId("surf-log").textContent).toContain("BAMLC0A1CAAA");
  });
});

describe("back navigation", () => {
  it("returns to the catalogue from a computed surface", () => {
    byKey.oas = { state: "ok", data: { data: OAS_OK, sources: ["fred"] } };
    localStorage.setItem("showme.surf.surface", "oas");
    render(<SURFPane code="SURF" />);
    fireEvent.click(screen.getByRole("button", { name: "All surfaces" }));
    expect(screen.getByTestId("surf-catalogue")).toBeTruthy();
  });
});

describe("user CSV", () => {
  it("lists the lines it did not import, with their line numbers", async () => {
    byKey.custom_csv = {
      state: "ok",
      data: {
        data: {
          status: "ok",
          surface: "custom_csv",
          title: "Your CSV surface (USER CSV)",
          unit: "",
          surface_grid: {
            x: [0],
            y: [0],
            x_labels: ["100"],
            y_labels: ["30"],
            z: [[0.2]],
          },
          missing: [],
          lineage: {
            sources: ["user_csv"],
            source_label: "USER CSV (imported, not market data)",
            as_of: null,
            rows: 1,
            cells: 1,
            fetch_log: [],
          },
          summary: { source_mode: "computed", as_of: null, points: 1, cells: 1 },
          errors: [{ line: 3, message: "z is not a finite number: 'abc'." }],
        },
      },
    };
    localStorage.setItem("showme.surf.surface", "custom_csv");
    render(<SURFPane code="SURF" />);
    const input = screen.getByLabelText("Choose CSV") as HTMLInputElement;
    const file = new File(["strike,dte,iv\n100,30,0.2\n100,60,abc\n"], "smile.csv", {
      type: "text/csv",
    });
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() =>
      expect(screen.getByRole("note", { name: "CSV lines not imported" })).toBeTruthy(),
    );
    expect(screen.getByText(/Line 3: z is not a finite number/)).toBeTruthy();
    expect(screen.getByText(/smile\.csv/)).toBeTruthy();
  });

  it("previews the first 20 parsed rows, numbered by file line, as USER CSV", async () => {
    const preview = Array.from({ length: 20 }, (_, i) => ({ line: i + 2, x: "100", y: String(30 + i), z: 0.2 + i / 1000 }));
    byKey.custom_csv = {
      state: "ok",
      data: {
        data: {
          status: "ok",
          surface: "custom_csv",
          title: "Your CSV surface (USER CSV)",
          unit: "",
          surface_grid: { x: [0], y: [0], x_labels: ["100"], y_labels: ["30"], z: [[0.2]] },
          missing: [],
          lineage: { sources: ["user_csv"], source_label: "USER CSV (imported, not market data)", as_of: null, rows: 25, cells: 25, fetch_log: [] },
          summary: { source_mode: "computed", as_of: null, points: 25, cells: 25 },
          errors: [],
          preview,
          rows_parsed: 25,
        },
      },
    };
    localStorage.setItem("showme.surf.surface", "custom_csv");
    render(<SURFPane code="SURF" />);
    const input = screen.getByLabelText("Choose CSV") as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [new File(["x,y,z\n100,30,0.2\n"], "pts.csv", { type: "text/csv" })] },
    });
    const section = await screen.findByRole("region", { name: "Imported CSV preview" });
    expect(within(section).getByText(/First 20 of 25 parsed rows · USER CSV \(not market data\)/)).toBeTruthy();
    expect(within(section).getAllByRole("row")).toHaveLength(21); // header + 20 rows
  });
});

describe("xccy basis controls", () => {
  const XCCY_ENTRY = {
    id: "xccy_basis",
    title: "EURUSD 3M implied cross-currency basis",
    category: "FX",
    description: "Implied from your forward.",
    views: ["table"],
    tier: "computed",
    source: "FRED spot and 3M rates plus your forward (keyless)",
    function: "SURF",
    needs: "Your 3M market forward quote",
  };

  beforeEach(() => {
    byKey.catalogue = {
      state: "ok",
      data: { data: { ...CATALOGUE, surfaces: [...CATALOGUE.surfaces, XCCY_ENTRY] } },
      error: null,
    };
  });

  it("asks for the pair and the 3M forward, and sends them only when applied", () => {
    localStorage.setItem("showme.surf.surface", "xccy_basis");
    render(<SURFPane code="SURF" />);
    const forward = screen.getByLabelText("3M market forward");
    fireEvent.change(forward, { target: { value: "1.0850" } });
    expect(calls.filter((c) => c?.surface === "xccy_basis").at(-1)?.forward).toBe("");
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    fireEvent.change(screen.getByLabelText("FX pair"), { target: { value: "GBPUSD" } });
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    const last = calls.filter((c) => c?.surface === "xccy_basis").at(-1);
    expect(last).toMatchObject({ surface: "xccy_basis", pair: "GBPUSD", forward: "1.0850" });
  });

  it("names the missing forward when the backend returns input_error", () => {
    byKey.xccy_basis = {
      state: "ok",
      data: {
        data: {
          status: "input_error",
          reason: "Enter the 3M market forward for EURUSD.",
          surface: "xccy_basis",
        },
      },
    };
    localStorage.setItem("showme.surf.surface", "xccy_basis");
    render(<SURFPane code="SURF" />);
    expect(screen.getByText(/Enter the 3M market forward for EURUSD/)).toBeTruthy();
  });
});

describe("SURF finish pass (surface-csv-import, surface-metrics-strip, policy path)", () => {
  beforeEach(() => {
    byKey.catalogue = {
      state: "ok",
      data: {
        data: {
          ...CATALOGUE,
          surfaces: [
            ...CATALOGUE.surfaces,
            {
              id: "policy_path",
              title: "Policy path (contract x date)",
              category: "Rates",
              description: "Implied policy path.",
              views: ["3d", "heat", "lines", "table"],
              tier: "computed",
              source: "yfinance",
              function: "SURF",
              needs: null,
            },
          ],
        },
      },
    };
  });

  it("offers a your-CSV import with its own columns on every grid surface", () => {
    byKey.oas = { state: "ok", data: { data: OAS_OK } };
    localStorage.setItem("showme.surf.surface", "oas");
    render(<SURFPane code="SURF" />);
    const panel = screen.getByTestId("surf-csv-import");
    expect(panel.textContent).toContain("Your CSV for this surface");
  });

  it("shows no CSV import for the catalogue or a surface with no grid schema", () => {
    localStorage.setItem("showme.surf.surface", "catalogue");
    render(<SURFPane code="SURF" />);
    expect(screen.queryByTestId("surf-csv-import")).toBeNull();
  });

  it("shows the shared metrics strip with gaps excluded and counted", () => {
    byKey.oas = { state: "ok", data: { data: OAS_OK } };
    localStorage.setItem("showme.surf.surface", "oas");
    render(<SURFPane code="SURF" />);
    const strip = screen.getByTestId("surface-metrics-strip");
    expect(strip.textContent).toContain("2 / 4");
    expect(strip.textContent).toContain("2 GAPS EXCLUDED");
  });

  it("names why the BIS CBPOL overlay is not drawn, and draws no policy constant", () => {
    byKey.policy_path = {
      state: "ok",
      data: {
        data: {
          status: "ok",
          surface: "policy_path",
          title: "Implied policy rate by contract (%)",
          unit: "%",
          surface_grid: {
            x: [0, 1],
            y: [0],
            x_labels: ["2026-10-01", "2026-10-02"],
            y_labels: ["ZQ Oct 2026"],
            z: [[4.3, 4.4]],
          },
          missing: [],
          implied_move_base: "ZQ Oct 2026",
          latest_implied: { "ZQ Oct 2026": 4.4 },
          cbpol_overlay: { status: "unavailable", reason: "BIS down", series: [] },
          lineage: { sources: ["yfinance"], source_label: "Yahoo ZQ and SR1 futures", as_of: "2026-10-02", fetch_log: [] },
          summary: { source_mode: "yfinance", as_of: "2026-10-02", points: 2, cells: 2 },
        },
      },
    };
    localStorage.setItem("showme.surf.surface", "policy_path");
    render(<SURFPane code="SURF" />);
    expect(screen.getByTestId("surf-policy-overlay")).toBeTruthy();
    expect(screen.getByText(/BIS CBPOL overlay not drawn: BIS down/)).toBeTruthy();
  });
});

describe("SURF licensed-feed surfaces take the user's own CSV", () => {
  it("opens the import from the card, never a live feed", () => {
    render(<SURFPane code="SURF" />);
    const cds = screen.getByTestId("surf-card-cds_curve");
    fireEvent.click(within(cds).getByRole("button", { name: "Import your CSV" }));
    expect(screen.getByTestId("surf-csv-only-panel")).toBeTruthy();
    expect(localStorage.getItem("showme.surf.surface")).toContain("cds_curve");
  });

  it("says there is no live feed, names what it needs, and draws only the imported file", async () => {
    localStorage.setItem("showme.surf.surface", "cds_curve");
    byKey.cds_curve = { state: "idle", data: undefined, error: null };
    render(<SURFPane code="SURF" />);
    const panel = screen.getByTestId("surf-csv-only-panel");
    expect(panel.textContent).toContain("No live feed for this surface");
    expect(panel.textContent).toContain("Needs: Licensed CDS quote feed");
    // The request is the SURF custom_csv call with this surface's schema, never a cds_curve grid.
    byKey.custom_csv = {
      state: "ok",
      data: {
        data: {
          status: "ok",
          surface: "custom_csv",
          title: "Your CSV surface (USER CSV)",
          unit: "",
          surface_grid: { x: [0], y: [0], x_labels: ["1Y"], y_labels: ["ACME"], z: [[85]] },
          missing: [],
          lineage: { sources: ["user_csv"], source_label: "USER CSV", as_of: null, rows: 1, cells: 1, fetch_log: [] },
          errors: [],
          preview: [{ line: 2, x: "1Y", y: "ACME", z: 85 }],
          rows_parsed: 1,
        },
      },
    };
    const input = panel.querySelector('input[type="file"]') as HTMLInputElement;
    fireEvent.change(input, {
      target: { files: [new File(["tenor,issuer,spread_bp\n1Y,ACME,85\n"], "cds.csv", { type: "text/csv" })] } });
    const badge = await screen.findByTestId("surf-csv-only-badge");
    expect(badge.textContent).toContain("USER CSV");
    expect(badge.textContent).toContain("not market data");
    expect(calls.some((c) => c?.surface === "custom_csv" && c?.schema === "cds_curve")).toBe(true);
  });
});
