/**
 * Imported-CSV surface for a vol or matrix pane (surface-csv-import).
 *
 * The user imports a CSV with the surface's own columns. The SURF backend validates it
 * against the per-surface schema and returns the grid; this section draws it beside the
 * live chart, badged USER CSV (never LIVE), with each rejected line named by number.
 * Nothing is requested until a file is chosen: the request lives in ImportedResult, which
 * is only mounted for an imported file.
 */
import { useState } from "react";
import { SurfaceView, type SurfaceViewId } from "@/viz";
import { useFunction } from "@/lib/useFunction";
import {
  gridCounts,
  toSurfaceData,
  type SurfGrid,
  type SurfGridLabels,
} from "@/functions/surf-catalogue";
import { CsvImportButton, type CsvSchemaId, type ImportedCsv } from "./CsvImportButton";
import { SurfaceInspectorToggle } from "./SurfaceInspectorToggle";
import {
  inspectorGridFromSurfaceData,
  type SurfaceInspectorLineage,
} from "./SurfaceInspector";

const SCHEMA_HINT: Record<CsvSchemaId, string> = {
  ivol: "Columns: strike, dte, iv (synonyms: tenor, expiry, vol)",
  ovdv: "Columns: delta, dte, skew (synonyms: tenor, expiry)",
  matrix: "Columns: row_key, col_key, value",
};

const VIEWS: SurfaceViewId[] = ["3d", "heat", "lines", "table"];

interface ImportedPayload {
  status?: string;
  reason?: string;
  errors?: Array<{ line: number; message: string }>;
  surface_grid?: SurfGrid | null;
  lineage?: SurfaceInspectorLineage;
  preview?: Array<{ x: string; y: string; z: number }>;
  schema?: string | null;
}

export interface CsvImportedSurfaceProps {
  schema: CsvSchemaId;
  axes: SurfGridLabels;
  title: string;
  testId: string;
}

export function CsvImportedSurface({
  schema,
  axes,
  title,
  testId,
}: CsvImportedSurfaceProps) {
  const [imported, setImported] = useState<ImportedCsv | null>(null);
  const [pickError, setPickError] = useState<string | null>(null);

  return (
    <section
      aria-label={`${title} imported CSV`}
      className="csv-imported-surface"
      data-testid={testId}
    >
      <div className="csv-imported-surface__head">
        <CsvImportButton
          schema={schema}
          schemaHint={SCHEMA_HINT[schema]}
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
        <ImportedResult
          key={imported.text}
          csv={imported}
          schema={schema}
          axes={axes}
          title={title}
          testId={testId}
        />
      ) : null}
    </section>
  );
}

interface ImportedResultProps {
  csv: ImportedCsv;
  schema: CsvSchemaId;
  axes: SurfGridLabels;
  title: string;
  testId: string;
}

/** Sends the chosen file to SURF custom_csv and draws what the backend validated. */
function ImportedResult({ csv, schema, axes, title, testId }: ImportedResultProps) {
  const query = useFunction<ImportedPayload>({
    code: "SURF",
    params: { surface: "custom_csv", csv_text: csv.text, schema },
    enabled: true,
  });
  const payload = query.data?.data;
  const ok = payload?.status === "ok" && payload.surface_grid ? payload.surface_grid : null;
  const surfaceData = toSurfaceData(ok, axes);
  const counts = gridCounts(ok);
  const skipped = payload?.errors ?? [];

  if (query.state === "loading" || query.state === "idle") {
    return (
      <p className="csv-imported-surface__note" role="status">
        Checking the CSV against the {schema} columns.
      </p>
    );
  }

  if (!ok || !surfaceData) {
    return (
      <div role="alert" className="csv-imported-surface__error">
        <strong>
          {query.state === "error"
            ? `The CSV check failed${query.error ? `: ${query.error.message}` : "."}`
            : (payload?.reason ?? "The CSV did not validate.")}
        </strong>
        {skipped.length ? (
          <ul>
            {skipped.slice(0, 10).map((err) => (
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

  return (
    <>
      {skipped.length ? (
        <details className="csv-imported-surface__skipped">
          <summary>{skipped.length} line(s) not imported</summary>
          <ul>
            {skipped.slice(0, 50).map((err) => (
              <li key={`${err.line}-${err.message}`}>
                Line {err.line}: {err.message}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      <SurfaceView
        data={surfaceData}
        views={VIEWS}
        defaultView="heat"
        height={260}
        title={title}
        subtitle={`${counts.finite} of ${counts.total} cells from your file`}
        source="USER CSV (imported, not market data)"
        asOf={null}
        note="Cells your file does not cover are gaps, never zero."
        exportName={`${testId}-user-csv`}
        testId={`${testId}-chart`}
      />
      {payload?.preview?.length ? (
        <details className="csv-imported-surface__skipped" data-testid={`${testId}-preview`}>
          <summary>
            Preview: first {payload.preview.length} cell(s) of {csv.name}
          </summary>
          <table style={{ width: "100%", fontSize: 12, fontVariantNumeric: "tabular-nums" }}>
            <thead>
              <tr>
                <th scope="col" style={{ textAlign: "left" }}>
                  {axes.xLabel}
                </th>
                <th scope="col" style={{ textAlign: "left" }}>
                  {axes.yLabel}
                </th>
                <th scope="col" style={{ textAlign: "right" }}>
                  {axes.zLabel}
                </th>
              </tr>
            </thead>
            <tbody>
              {payload.preview.map((cell) => (
                <tr key={`${cell.x}|${cell.y}`}>
                  <td>{cell.x}</td>
                  <td>{cell.y}</td>
                  <td style={{ textAlign: "right" }}>{cell.z}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </details>
      ) : null}
      <SurfaceInspectorToggle
        inspector={{
          payload: query.data,
          grid: inspectorGridFromSurfaceData(surfaceData),
          lineage: payload?.lineage ?? null,
          exportName: `${testId}-user-csv`,
          testId,
          summary: [
            { label: "Source", value: "USER CSV (imported, not market data)" },
            { label: "File", value: csv.name },
            { label: "Schema", value: schema },
            { label: "Cells", value: `${counts.finite} of ${counts.total}` },
          ],
        }}
      />
    </>
  );
}
