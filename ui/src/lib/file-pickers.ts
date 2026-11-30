/**
 * Native file pickers and native saves for the desktop app.
 *
 * The Tauri dialog plugin is loaded on demand, so the browser build never imports it. Outside
 * Tauri every call reports "unavailable" and the caller keeps its in-app path. A save reports
 * one of the same failure causes the managed store reports (files.py), so the user sees the same
 * words whichever path wrote the file.
 */
import { invoke, isInTauri } from "./tauri";

export type PickResult<T> =
  | { status: "picked"; value: T }
  | { status: "cancelled" }
  | { status: "unavailable"; reason: string };

export interface SaveDialogOptions {
  defaultPath?: string;
  title?: string;
}

export type NativeSaveOutcome =
  | { status: "saved"; path: string; sizeBytes: number }
  | { status: "cancelled" }
  | { status: "failed"; category: string; message: string }
  | { status: "unavailable"; reason: string };

const UNAVAILABLE = "Native save dialogs are available in the desktop app.";

/** Plain-language cause for each save-failure category. Mirrors WRITE_CATEGORY_TEXT in files.py. */
const SAVE_CAUSE: Record<string, string> = {
  folder_missing: "The folder does not exist. Choose another folder.",
  permission_denied:
    "The folder is not writable. Choose another folder or fix its permissions.",
  file_locked: "The file is open in another program. Close it there, then save again.",
  disk_full: "The disk is full. Free some space, then save again.",
  incomplete_write: "The write did not finish. The existing file was left unchanged.",
  write_failed: "The file could not be written.",
};

/**
 * The message for a failed native save. Unknown categories fall back to the generic cause, and
 * the backend's own reason is kept in brackets so no detail is lost.
 */
export function describeSaveFailure(category: string | undefined, reason?: string): string {
  const cause = SAVE_CAUSE[category ?? ""] ?? SAVE_CAUSE.write_failed;
  const detail = reason?.trim();
  return detail ? `Save failed: ${cause} (${detail})` : `Save failed: ${cause}`;
}

/** Reads the category and reason from a rejected Tauri command (the Rust error is serialized JSON). */
export function saveFailureFromError(err: unknown): { category: string; reason: string } {
  if (err && typeof err === "object") {
    const e = err as { category?: unknown; reason?: unknown };
    if (typeof e.category === "string") {
      return { category: e.category, reason: typeof e.reason === "string" ? e.reason : "" };
    }
    if (typeof e.reason === "string") return { category: "write_failed", reason: e.reason };
  }
  if (typeof err === "string") return { category: "write_failed", reason: err };
  return { category: "write_failed", reason: err instanceof Error ? err.message : "" };
}

/** Opens the native save dialog. Resolves to the chosen path, or cancelled. */
export async function pickSavePath(
  options: SaveDialogOptions = {},
): Promise<PickResult<string>> {
  if (!isInTauri()) return { status: "unavailable", reason: UNAVAILABLE };
  try {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const path = await save({ defaultPath: options.defaultPath, title: options.title });
    return path ? { status: "picked", value: path } : { status: "cancelled" };
  } catch (err) {
    return {
      status: "unavailable",
      reason: err instanceof Error ? err.message : "The save dialog could not be opened.",
    };
  }
}

/** Saves text to a path the user picks in the native dialog. */
export async function saveTextWithNativeDialog(
  defaultName: string,
  text: string,
): Promise<NativeSaveOutcome> {
  const picked = await pickSavePath({ defaultPath: defaultName, title: "Save as" });
  if (picked.status === "cancelled") return { status: "cancelled" };
  if (picked.status === "unavailable") return picked;
  const bytes = Array.from(new TextEncoder().encode(text));
  return writeBytes("write_file_to_path", { path: picked.value, bytes });
}

export type NativeOpenOutcome =
  | { status: "opened"; name: string; text: string }
  | { status: "cancelled" }
  | { status: "failed"; message: string }
  | { status: "unavailable"; reason: string };

/**
 * Opens the native open dialog for a notebook and reads the chosen file in Rust. The renderer
 * never names the path: only the file the user picked is read, and only as UTF-8 text.
 * Outside the desktop app it reports unavailable, and the caller keeps its file input.
 */
export async function pickNotebookWithNativeDialog(): Promise<NativeOpenOutcome> {
  if (!isInTauri()) return { status: "unavailable", reason: UNAVAILABLE };
  try {
    const picked = await invoke<{ name: string; text: string } | null>("pick_notebook_file");
    if (!picked) return { status: "cancelled" };
    return { status: "opened", name: picked.name, text: picked.text };
  } catch (err) {
    const reason = err instanceof Error ? err.message : typeof err === "string" ? err : "";
    return {
      status: "failed",
      message: reason ? `The notebook could not be opened: ${reason}` : "The notebook could not be opened.",
    };
  }
}

/**
 * Opens the native open dialog for a surface or GEX CSV and reads the chosen file in Rust (2 MB
 * cap, checked before the read). Same contract as the notebook picker: the renderer never names a
 * path, so the fs scope is unchanged. Outside the desktop app it reports unavailable, and the
 * caller keeps the webview file input.
 */
export async function pickCsvWithNativeDialog(): Promise<NativeOpenOutcome> {
  if (!isInTauri()) return { status: "unavailable", reason: UNAVAILABLE };
  try {
    const picked = await invoke<{ name: string; text: string } | null>("pick_csv_file");
    if (!picked) return { status: "cancelled" };
    return { status: "opened", name: picked.name, text: picked.text };
  } catch (err) {
    const reason = err instanceof Error ? err.message : typeof err === "string" ? err : "";
    return {
      status: "failed",
      message: reason ? `The file could not be imported: ${reason}` : "The file could not be imported.",
    };
  }
}

/**
 * Copies a managed file, byte for byte, to a path the user picks in the native dialog. The copy
 * is made in Rust from the stored file, so the bytes never pass through the page.
 */
export async function copyManagedFileWithNativeDialog(
  sourcePath: string,
  defaultName: string,
): Promise<NativeSaveOutcome> {
  const picked = await pickSavePath({ defaultPath: defaultName, title: "Save a copy" });
  if (picked.status === "cancelled") return { status: "cancelled" };
  if (picked.status === "unavailable") return picked;
  return writeBytes("copy_managed_file_to_path", {
    source: sourcePath,
    path: picked.value,
  });
}

async function writeBytes(
  command: "write_file_to_path" | "copy_managed_file_to_path",
  args: Record<string, unknown>,
): Promise<NativeSaveOutcome> {
  try {
    const done = await invoke<{ path: string; size_bytes: number }>(command, args);
    return { status: "saved", path: done.path, sizeBytes: done.size_bytes };
  } catch (err) {
    const { category, reason } = saveFailureFromError(err);
    return { status: "failed", category, message: describeSaveFailure(category, reason) };
  }
}
