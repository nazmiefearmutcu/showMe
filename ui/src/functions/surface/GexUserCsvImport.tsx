/**
 * GEX user CSV import (surface-csv-import, GEX ladder). The user's own strike-level file
 * (strike, gex) is sent to the GEX handler, which validates it and returns the sorted
 * ladder. The chart is the kit's BarChart, badged USER CSV (never LIVE). The gamma flip and
 * the walls are not derived from a strike-level file; the panel says so.
 *
 * Nothing is requested until a file is chosen: the request lives in GexUserCsvResult,
 * which is only mounted for an imported file.
 */
import { useState } from "react";
import { BarChart, formatCompact } from "@/viz";
import { StatCard } from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { CsvImportButton, type ImportedCsv } from "./CsvImportButton";

export const GEX_CSV_HINT =
  "Columns: strike, gex (one row per strike). Header aliases, comma, semicolon or tab delimiters accepted.";

interface GexUserRow {
  strike: number;
  gex: number;
  cumulative_gex?: number;
}

interface GexUserPayload {
  status?: string;
  reason?: string | null;
  data_label?: string;
  rows?: GexUserRow[];
  summary?: { net_gex?: number | null; n_strikes?: number };
  errors?: Array<{ line: number; message: string }>;
  preview?: GexUserRow[];
  notes?: string[];
}

export interface GexUserCsvImportProps {
  testId?: string;
}

export function GexUserCsvImport({ testId = "gex-csv" }: GexUserCsvImportProps) {
  const [imported, setImported] = useState<ImportedCsv | null>(null);
  const [pickError, setPickError] = useState<string | null>(null);

  return (
    <section
      aria-label="GEX imported CSV"
      className="csv-imported-surface"
      data-testid={testId}
    >
      <div className="csv-imported-surface__head">
        <CsvImportButton
          schema="gex"
          schemaHint={GEX_CSV_HINT}
          onImport={(csv) => {
            setPickError(null);
            setImported(csv);
          }}
          onError={setPickError}
        />
        {imported ? (
          <>
            <span className="csv-imported-surface__badge" data-testid={`${testId}-badge`}>
              USER CSV · not market data · {imported.name}
            </span>
            <button
              type="button"
              className="btn"
              onClick={() => {
                setImported(null);
                setPickError(null);
              }}
            >
              Clear import
            </button>
          </>
        ) : null}
      </div>

      {pickError ? (
        <p role="alert" className="csv-imported-surface__error">
          {pickError}
        </p>
      ) : null}

      {imported ? (
        <GexUserCsvResult key={imported.text} csv={imported} testId={testId} />
      ) : null}
    </section>
  );
}

interface GexUserCsvResultProps {
  csv: ImportedCsv;
  testId: string;
}

/** Sends the chosen file to GEX as user_csv_text and draws what the handler validated. */
function GexUserCsvResult({ csv, testId }: GexUserCsvResultProps) {
  const query = useFunction<GexUserPayload>({
    code: "GEX",
    params: { user_csv_text: csv.text },
    enabled: true,
  });
  const payload = query.data?.data;
  const rows = payload?.rows ?? [];
  const errors = payload?.errors ?? [];

  if (query.state === "loading" || query.state === "idle") {
    return (
      <p className="csv-imported-surface__note" role="status">
        Checking the CSV against the GEX columns.
      </p>
    );
  }

  if (query.state === "error" || payload?.status !== "ok" || rows.length === 0) {
    return (
      <div role="alert" className="csv-imported-surface__error">
        <strong>
          {query.state === "error"
            ? `The CSV check failed${query.error ? `: ${query.error.message}` : "."}`
            : (payload?.reason ?? "The CSV did not validate.")}
        </strong>
        {errors.length ? (
          <ul>
            {errors.slice(0, 10).map((err) => (
              <li key={`${err.line}-${err.message}`}>
                {err.line > 0 ? `Line ${err.line}: ` : ""}
                {err.message}
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    );
  }

  const net = payload?.summary?.net_gex ?? null;
  const count = payload?.summary?.n_strikes ?? rows.length;

  return (
    <>
      {errors.length ? (
        <details
          className="csv-imported-surface__skipped"
          data-testid={`${testId}-skipped`}
        >
          <summary>{errors.length} line(s) not imported</summary>
          <ul>
            {errors.slice(0, 50).map((err) => (
              <li key={`${err.line}-${err.message}`}>
                Line {err.line}: {err.message}
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
          gap: 8,
          fontVariantNumeric: "tabular-nums",
        }}
      >
        <StatCard
          label="Net GEX (your file)"
          value={net === null ? "—" : formatCompact(net)}
          caption={`${count} STRIKE${count === 1 ? "" : "S"} LISTED`}
          tone={net === null ? "neutral" : net < 0 ? "negative" : "positive"}
        />
      </div>

      <BarChart
        title="Net GEX by strike (your file)"
        subtitle={`${count} strike${count === 1 ? "" : "s"} from ${csv.name}`}
        categories={rows.map((row) => String(row.strike))}
        series={[
          {
            id: "gex",
            label: "Net GEX",
            values: rows.map((row) => row.gex),
          },
        ]}
        colorBySign
        height={260}
        source="USER CSV (imported, not market data)"
        asOf={null}
        note="A strike your file does not list is not drawn. Gamma flip and walls need the option chain, so they are not derived from this file."
        exportName={`${testId}-user-csv`}
        testId={`${testId}-chart`}
      />

      {payload?.preview?.length ? (
        <details
          className="csv-imported-surface__skipped"
          data-testid={`${testId}-preview`}
        >
          <summary>
            Preview: first {payload.preview.length} strike(s) of {csv.name}
          </summary>
          <table
            style={{ width: "100%", fontSize: 12, fontVariantNumeric: "tabular-nums" }}
          >
            <thead>
              <tr>
                <th scope="col" style={{ textAlign: "left" }}>
                  Strike
                </th>
                <th scope="col" style={{ textAlign: "right" }}>
                  Net GEX
                </th>
                <th scope="col" style={{ textAlign: "right" }}>
                  Cumulative
                </th>
              </tr>
            </thead>
            <tbody>
              {payload.preview.map((row) => (
                <tr key={row.strike}>
                  <td>{row.strike}</td>
                  <td style={{ textAlign: "right" }}>{row.gex}</td>
                  <td style={{ textAlign: "right" }}>{row.cumulative_gex ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      ) : null}
    </>
  );
}
