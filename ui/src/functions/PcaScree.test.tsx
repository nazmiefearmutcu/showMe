/**
 * SURFCMP: PCAS scree and loading grid. The viz kit is replaced by probes so the
 * test pins exactly what the panel hands to BarChart and Heatmap (real numbers,
 * gaps as null, the sample warning shown).
 */
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const probes: { bar?: Record<string, unknown>; heat?: Record<string, unknown> } = {};
vi.mock("@/viz", () => ({
  BarChart: (props: Record<string, unknown>) => {
    probes.bar = props;
    return null;
  },
  Heatmap: (props: Record<string, unknown>) => {
    probes.heat = props;
    return null;
  },
}));

import { PcaScreePanel } from "./PcaScree";

afterEach(() => {
  probes.bar = undefined;
  probes.heat = undefined;
});

const PAYLOAD = {
  as_of: "2026-11-27",
  samples: 120,
  sample_warning: null,
  scree: [
    { component: "PC1", pc_index: 0, explained_pct: 62.5, cumulative_pct: 62.5 },
    { component: "PC2", pc_index: 1, explained_pct: 25, cumulative_pct: 87.5 },
    { component: "PC3", pc_index: 2, explained_pct: null, cumulative_pct: 90 },
  ],
  loading_matrix: {
    pcs: ["PC1", "PC2"],
    symbols: ["AAA", "BBB"],
    values: [
      [0.7, 0.7],
      [0.6, -0.6],
    ],
  },
};

describe("PcaScreePanel", () => {
  it("renders nothing without a payload", () => {
    const { container } = render(<PcaScreePanel payload={undefined} />);
    expect(container.firstChild).toBeNull();
  });

  it("passes the real explained and cumulative shares to the scree, gaps as null", () => {
    render(<PcaScreePanel payload={PAYLOAD} />);
    expect(probes.bar?.categories).toEqual(["PC1", "PC2", "PC3"]);
    const series = probes.bar?.series as Array<{
      id: string;
      values: (number | null)[];
      kind?: string;
    }>;
    expect(series.find((s) => s.id === "explained")?.values).toEqual([62.5, 25, null]);
    const cumulative = series.find((s) => s.id === "cumulative");
    expect(cumulative?.kind).toBe("line");
    expect(cumulative?.values).toEqual([62.5, 87.5, 90]);
    expect(probes.bar?.asOf).toBe("2026-11-27");
  });

  it("passes the PC-by-asset loading grid to the heatmap with rows as components", () => {
    render(<PcaScreePanel payload={PAYLOAD} />);
    expect(probes.heat?.rows).toEqual(["PC1", "PC2"]);
    expect(probes.heat?.cols).toEqual(["AAA", "BBB"]);
    expect(probes.heat?.values).toEqual([
      [0.7, 0.7],
      [0.6, -0.6],
    ]);
  });

  it("shows the backend short-sample warning as a status line", () => {
    render(
      <PcaScreePanel
        payload={{ ...PAYLOAD, sample_warning: "Only 30 return observations; unstable." }}
      />,
    );
    expect(screen.getByTestId("pca-sample-warning").textContent).toContain("Only 30");
  });

  it("omits the grid when the backend sent no loading matrix", () => {
    render(<PcaScreePanel payload={{ scree: PAYLOAD.scree }} />);
    expect(probes.bar).toBeDefined();
    expect(probes.heat).toBeUndefined();
  });
});
