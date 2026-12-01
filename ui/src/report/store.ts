/**
 * Client side of report documents: the RPT function (saved to the app data folder)
 * and a browser download for HTML exports.
 *
 * Backend refusals (bad id, oversize document, unreadable store) come back as an
 * `input_error` status; they are thrown here with the backend's own reason, so the
 * pane can show it next to the Save button instead of failing silently.
 */
import { runFunction } from "@/lib/functions";
import type { ReportDocument } from "./model";

export interface SavedReportMeta {
  id: string;
  title: string;
  saved_at: string | null;
  blocks: number;
}

export interface SavedReport extends SavedReportMeta {
  document: ReportDocument;
}

interface RptEnvelope {
  status?: string;
  reason?: string;
  reports?: SavedReportMeta[];
  report?: SavedReport | SavedReportMeta;
  deleted?: boolean;
  skipped?: number;
}

async function callRpt(
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<RptEnvelope> {
  const res = await runFunction<RptEnvelope>("RPT", { params, signal });
  const data = (res.data ?? {}) as RptEnvelope;
  if (data.status === "input_error") {
    throw new Error(data.reason ?? "The report store refused the request.");
  }
  return data;
}

export async function listReports(
  signal?: AbortSignal,
): Promise<{ reports: SavedReportMeta[]; skipped: number }> {
  const data = await callRpt({ action: "list" }, signal);
  return {
    reports: Array.isArray(data.reports) ? data.reports : [],
    skipped: data.skipped ?? 0,
  };
}

export async function saveReport(
  document: ReportDocument,
  options: { id?: string; title: string },
): Promise<SavedReportMeta> {
  const data = await callRpt({
    action: "save",
    id: options.id ?? "",
    title: options.title,
    document,
  });
  if (!data.report) throw new Error("The report store did not confirm the save.");
  return data.report as SavedReportMeta;
}

export async function loadReport(id: string): Promise<SavedReport> {
  const data = await callRpt({ action: "load", id });
  if (data.status !== "ok" || !data.report || !("document" in data.report)) {
    throw new Error(data.reason ?? `No saved report '${id}'.`);
  }
  return data.report as SavedReport;
}

export async function deleteReport(id: string): Promise<boolean> {
  const data = await callRpt({ action: "delete", id });
  return data.deleted === true;
}

/** Saves a text file through the browser. Returns false when the browser cannot do it. */
export function downloadText(
  filename: string,
  text: string,
  mime = "text/html;charset=utf-8",
): boolean {
  try {
    const blob = new Blob([text], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // The object URL is released with the page; a late revoke must not surface as an error.
      }
    }, 1000);
    return true;
  } catch {
    return false;
  }
}

/**
 * Prints an HTML document through a hidden frame with the webview's print dialog.
 * "Save as PDF" in that dialog writes the PDF; the @page rules in the document set
 * the running header, footer and page numbers. Returns false when printing is not
 * available in this environment.
 */
export function printHtml(html: string, onRefused?: () => void): boolean {
  try {
    const frame = document.createElement("iframe");
    frame.setAttribute("aria-hidden", "true");
    frame.setAttribute("title", "Report print frame");
    frame.style.cssText =
      "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden";
    frame.onload = () => {
      const win = frame.contentWindow;
      if (!win) {
        onRefused?.();
      } else {
        try {
          win.focus();
          win.print();
        } catch {
          // The host refused the print; the caller hears about it and the frame is removed below.
          onRefused?.();
        }
      }
      window.setTimeout(() => frame.remove(), 1500);
    };
    frame.srcdoc = html;
    document.body.appendChild(frame);
    return true;
  } catch {
    return false;
  }
}

/** A file name safe on every desktop: lowercase slug, date stamp, extension. */
export function reportFilename(
  title: string,
  extension: string,
  now: Date = new Date(),
): string {
  const slug =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60) || "report";
  const stamp = now.toISOString().slice(0, 10);
  return `${slug}-${stamp}.${extension}`;
}
