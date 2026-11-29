/**
 * Writes a workbook's XLSX bytes into the managed FILES store, recorded with source SHEET.
 * Kept apart from io.ts so the import and export engine stays free of the function runner.
 */
import { runFunction } from "@/lib/functions";
import { bytesToBase64 } from "./io";

interface FilesWriteData {
  readonly status?: string;
  readonly reason?: string;
  readonly row?: { readonly name: string; readonly source: string };
}

/** Stores the bytes as `name` in FILES and returns the stored name (suffixed when the name was taken). */
export async function storeXlsxInFiles(bytes: Uint8Array, name: string): Promise<string> {
  const result = await runFunction<FilesWriteData>("FILES", {
    params: {
      action: "sheet_export",
      name,
      content: bytesToBase64(bytes),
      encoding: "base64",
    },
    timeoutMs: 30_000,
  });
  const data = result.data;
  if (!data || data.status === "input_error" || data.status === "write_error") {
    throw new Error(data?.reason ?? "The workbook could not be written to FILES.");
  }
  return data.row?.name ?? name;
}
