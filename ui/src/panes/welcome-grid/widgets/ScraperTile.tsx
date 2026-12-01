import { useMemo, useState, type FormEvent } from "react";
import { Empty } from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { asOfLabel } from "./TileParts";

const STORAGE_KEY = "showme.home.scraper.url";
export const SCRAPE_FORMATS = ["auto", "html", "json", "csv", "rss"] as const;
type ScrapeFormat = (typeof SCRAPE_FORMATS)[number];

interface ScrapePayload {
  status?: "ok" | "rejected" | "fetch_failed" | "unsupported" | "empty";
  reason?: string;
  format?: string;
  columns?: string[];
  rows?: Array<Record<string, unknown>>;
  row_count?: number;
  table_count?: number;
  table_index?: number;
  truncated?: boolean;
  source_url?: string;
  as_of?: string | null;
}

interface Submitted {
  url: string;
  format: ScrapeFormat;
  tableIndex: number;
}

function readStoredUrl(): string {
  try {
    return localStorage.getItem(STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

function storeUrl(url: string): void {
  try {
    localStorage.setItem(STORAGE_KEY, url);
  } catch {
    /* the URL is simply not remembered */
  }
}

/** Host name of a URL for the source line, or the raw text when it does not parse. */
export function sourceHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Numbers and number-like text (1,234.5, -2%, 3.1e2) right-align; other text stays left. */
export function isNumericCell(v: unknown): boolean {
  if (typeof v === "number") return Number.isFinite(v);
  if (typeof v !== "string") return false;
  return /^[+\-−]?\d[\d,_ ]*(\.\d+)?(e[+-]?\d+)?%?$/i.test(v.trim());
}

function cellText(v: unknown): string {
  if (v === null || v === undefined) return "—";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

/**
 * Table from a URL the user enters. Fetches only when submitted; there is no
 * background refresh. The backend refuses private addresses and reports every
 * failure by name, so an unreadable page shows a reason, never sample rows.
 */
export function ScraperTile() {
  const [draft, setDraft] = useState<string>(() => readStoredUrl());
  const [format, setFormat] = useState<ScrapeFormat>("auto");
  const [tableIndex, setTableIndex] = useState<number>(0);
  const [submitted, setSubmitted] = useState<Submitted | null>(null);

  const params = useMemo(
    () =>
      submitted
        ? {
            url: submitted.url,
            format: submitted.format,
            table_index: submitted.tableIndex,
          }
        : {},
    [submitted],
  );
  const { state, data, error } = useFunction<ScrapePayload>({
    code: "SCRAPE",
    params,
    enabled: submitted !== null,
  });
  const payload: ScrapePayload = data?.data ?? {};

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const url = draft.trim();
    storeUrl(url);
    setSubmitted({
      url,
      format,
      tableIndex: Math.max(0, Math.min(19, Math.trunc(tableIndex) || 0)),
    });
  };

  let body;
  if (!submitted) {
    body = (
      <p className="wgt__empty">
        Enter a page, JSON, CSV or RSS address. It is read once when you load it.
      </p>
    );
  } else if (state === "loading" || state === "idle") {
    body = <p className="wgt__empty">Reading {sourceHost(submitted.url)}</p>;
  } else if (state === "error") {
    body = (
      <Empty title="Scraper unavailable" body={error?.message ?? "The request failed."} />
    );
  } else if (payload.status === "ok" && payload.rows && payload.columns) {
    body = (
      <div className="scr__scroll">
        <table className="wgt__table" aria-label={`Rows from ${sourceHost(submitted.url)}`}>
          <thead>
            <tr>
              {payload.columns.map((c) => (
                <th key={c} scope="col">
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {payload.rows.map((row, i) => (
              <tr key={i}>
                {payload.columns?.map((c) => {
                  const v = row[c];
                  const numeric = isNumericCell(v);
                  return (
                    <td key={c} className={numeric ? "wgt__num" : undefined}>
                      {cellText(v)}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  } else {
    const titles: Record<string, string> = {
      rejected: "Address not read",
      fetch_failed: "Page could not be read",
      unsupported: "No table found",
      empty: "Table is empty",
    };
    body = (
      <Empty
        title={titles[payload.status ?? ""] ?? "Nothing to show"}
        body={payload.reason ?? "The backend returned no rows for this address."}
      />
    );
  }

  const asOfMs = payload.as_of ? Date.parse(payload.as_of) : Number.NaN;
  const sourceLine = submitted
    ? `Source: ${sourceHost(submitted.url)} (you entered this URL)`
    : "Source: none yet";

  return (
    <div className="wgt wgt--scraper" data-testid="widget-web-scraper">
      <form className="scr__form" onSubmit={submit} aria-label="Scrape a table from a URL">
        <label className="scr__field scr__field--url">
          <span className="scr__label">URL</span>
          <input
            type="url"
            className="scr__input"
            value={draft}
            placeholder="https://…"
            onChange={(e) => setDraft(e.target.value)}
          />
        </label>
        <label className="scr__field">
          <span className="scr__label">Format</span>
          <select
            className="scr__input"
            value={format}
            onChange={(e) => setFormat(e.target.value as ScrapeFormat)}
          >
            {SCRAPE_FORMATS.map((f) => (
              <option key={f} value={f}>
                {f}
              </option>
            ))}
          </select>
        </label>
        <label className="scr__field scr__field--narrow">
          <span className="scr__label">Table</span>
          <input
            type="number"
            min={0}
            max={19}
            className="scr__input u-tabular"
            value={tableIndex}
            onChange={(e) => setTableIndex(Number(e.target.value))}
          />
        </label>
        <button type="submit" className="btn btn--accent" disabled={!draft.trim()}>
          Read
        </button>
      </form>
      <div className="scr__body">{body}</div>
      <footer className="wgt__foot">
        <span>{sourceLine}</span>
        <span>
          As of {asOfLabel(Number.isNaN(asOfMs) ? null : asOfMs)}
          {payload.truncated ? " · page cut at 2 MB" : ""}
        </span>
      </footer>
    </div>
  );
}
