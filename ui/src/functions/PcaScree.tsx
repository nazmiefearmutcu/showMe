/**
 * SURFCMP: principal-component panel for PCAS. Draws the scree (variance explained
 * per component with a cumulative line) and the PC-by-asset loading grid, both from
 * the backend's real decomposition. Missing values stay gaps; nothing is invented.
 */
import { BarChart, Heatmap } from "@/viz";

export interface PcaScreeRow {
  component?: unknown;
  explained_pct?: unknown;
  cumulative_pct?: unknown;
}

export interface PcaLoadingMatrix {
  pcs?: unknown;
  symbols?: unknown;
  values?: unknown;
}

export interface PcaPanelPayload {
  [key: string]: unknown;
  scree?: unknown;
  loading_matrix?: unknown;
  sample_warning?: unknown;
  samples?: unknown;
  as_of?: unknown;
}

const SOURCE = "yfinance daily returns (live history)";

/** A finite number, or null: a missing value is a gap, never zero. */
function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)) : [];
}

function screeRows(value: unknown): PcaScreeRow[] {
  if (!Array.isArray(value)) return [];
  return value.filter((row): row is PcaScreeRow => typeof row === "object" && row !== null);
}

function loadingValues(
  value: unknown,
  pcCount: number,
  symbolCount: number,
): (number | null)[][] | null {
  if (!Array.isArray(value)) return null;
  const grid: (number | null)[][] = [];
  for (let r = 0; r < pcCount; r += 1) {
    const raw = Array.isArray(value[r]) ? (value[r] as unknown[]) : [];
    const row: (number | null)[] = [];
    for (let c = 0; c < symbolCount; c += 1) row.push(finiteOrNull(raw[c]));
    grid.push(row);
  }
  return grid;
}

export function PcaScreePanel({ payload }: { payload: PcaPanelPayload | undefined }) {
  if (!payload) return null;
  const rows = screeRows(payload.scree);
  const matrix = (payload.loading_matrix ?? {}) as PcaLoadingMatrix;
  const pcs = stringList(matrix.pcs);
  const symbols = stringList(matrix.symbols);
  const values = loadingValues(matrix.values, pcs.length, symbols.length);
  const asOf = typeof payload.as_of === "string" ? payload.as_of : undefined;
  const warning =
    typeof payload.sample_warning === "string" ? payload.sample_warning : null;
  const samples = typeof payload.samples === "number" ? payload.samples : null;

  if (rows.length === 0 && !values) return null;

  return (
    <section className="portfolio-pca-panel" aria-label="Principal components">
      {warning ? (
        <p
          role="status"
          className="portfolio-analytics-muted"
          data-testid="pca-sample-warning"
        >
          {warning}
        </p>
      ) : null}
      {rows.length > 0 ? (
        <BarChart
          title="Scree"
          subtitle={`Variance explained per component, with the cumulative share${samples != null ? `; ${samples} return observations` : ""}`}
          categories={rows.map((row) => String(row.component ?? ""))}
          series={[
            {
              id: "explained",
              label: "Explained %",
              values: rows.map((row) => finiteOrNull(row.explained_pct)),
            },
            {
              id: "cumulative",
              label: "Cumulative %",
              kind: "line",
              values: rows.map((row) => finiteOrNull(row.cumulative_pct)),
            },
          ]}
          valueFormat={{ suffix: "%", decimals: 1 }}
          height={200}
          source={SOURCE}
          asOf={asOf}
          exportName="pca-scree"
        />
      ) : null}
      {values && pcs.length > 0 && symbols.length > 0 ? (
        <Heatmap
          title="Loadings"
          subtitle="Principal component by asset. Sign shows direction; each component is normalised so its net loading is non-negative."
          rows={pcs}
          cols={symbols}
          values={values}
          scale="diverging"
          valueFormat={{ decimals: 2 }}
          height={220}
          source={SOURCE}
          asOf={asOf}
          exportName="pca-loadings"
        />
      ) : null}
    </section>
  );
}
