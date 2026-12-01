/**
 * CSV import for a surface pane (surface-csv-import). A visible button opens the file picker.
 *
 * Desktop: the native open dialog is shown by the Rust command `pick_csv_file`, which reads the
 * picked file itself (2 MB cap) and returns its text. The renderer never names a path, so the
 * fs scope stays locked to the app folder (SEC-03). Browser builds use the webview file input,
 * which gives the same picker with the file content.
 */
import { useId, useRef, type ChangeEvent } from "react";
import { SURF_CSV_MAX_BYTES } from "@/functions/surf-catalogue";
import type { CsvSchemaId } from "@/functions/surf-csv-schemas";
import { pickCsvWithNativeDialog } from "@/lib/file-pickers";
import { isInTauri } from "@/lib/tauri";

export type { CsvSchemaId } from "@/functions/surf-csv-schemas";

export interface ImportedCsv {
  name: string;
  text: string;
}

/** Reads a user CSV as text. Rejects with a readable message for an oversized or unreadable file. */
export function readCsvFile(
  file: File,
  maxBytes: number = SURF_CSV_MAX_BYTES,
): Promise<ImportedCsv> {
  return new Promise((resolve, reject) => {
    if (file.size > maxBytes) {
      reject(
        new Error(
          `The file is ${(file.size / 1024 / 1024).toFixed(1)} MB; the limit is ${(maxBytes / 1024 / 1024).toFixed(0)} MB.`,
        ),
      );
      return;
    }
    const reader = new FileReader();
    reader.onload = () => resolve({ name: file.name, text: String(reader.result ?? "") });
    reader.onerror = () => reject(new Error("The file could not be read."));
    reader.readAsText(file);
  });
}

export interface CsvImportButtonProps {
  /**
   * The surface's column schema id (a SURF_CSV_SCHEMAS key, or "gex" for the GEX ladder),
   * shown as a data attribute only.
   */
  schema: CsvSchemaId | "gex";
  schemaHint: string;
  onImport: (csv: ImportedCsv) => void;
  onError: (message: string) => void;
  disabled?: boolean;
}

export function CsvImportButton({
  schema,
  schemaHint,
  onImport,
  onError,
  disabled,
}: CsvImportButtonProps) {
  const inputId = useId();
  const inputRef = useRef<HTMLInputElement>(null);

  const onPick = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // Let the same file be picked again after an error.
    event.target.value = "";
    if (!file) return;
    try {
      onImport(await readCsvFile(file));
    } catch (error) {
      onError(error instanceof Error ? error.message : "The file could not be read.");
    }
  };

  const openPicker = async () => {
    if (!isInTauri()) {
      inputRef.current?.click();
      return;
    }
    const outcome = await pickCsvWithNativeDialog();
    if (outcome.status === "opened") onImport({ name: outcome.name, text: outcome.text });
    else if (outcome.status === "failed") onError(outcome.message);
    else if (outcome.status === "unavailable") inputRef.current?.click();
    // "cancelled": the user closed the dialog; nothing to report.
  };

  return (
    <div className="csv-import-button" data-schema={schema}>
      <button
        type="button"
        className="btn csv-import-button__label"
        disabled={disabled}
        onClick={() => void openPicker()}
        aria-describedby={`${inputId}-hint`}
      >
        Import CSV
      </button>
      <input
        id={inputId}
        ref={inputRef}
        type="file"
        tabIndex={-1}
        aria-hidden="true"
        accept=".csv,.tsv,.txt,text/csv"
        disabled={disabled}
        onChange={onPick}
        className="visually-hidden"
      />
      <span id={`${inputId}-hint`} className="csv-import-button__hint">
        {schemaHint}
      </span>
    </div>
  );
}
