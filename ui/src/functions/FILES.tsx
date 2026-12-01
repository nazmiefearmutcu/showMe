/**
 * FILES — the managed file store under the app data folder.
 *
 * The backend (files.py) owns the store and every rule: source is recorded at
 * write time, names are validated, writes are atomic, and deletes go to a
 * recoverable trash. This pane lists, previews, uploads, saves, renames and
 * moves files through that handler.
 *
 * Keyboard: F2 renames the single selected file; Delete asks to move the selected
 * files to the trash; Enter previews the focused row. In the desktop app, O opens the
 * previewed file with its default application, L shows it in its folder and C saves a
 * copy of it. Desktop-only actions are disabled elsewhere, and the pane says why.
 */
import { useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent } from "react";
import {
  ConfirmDialog,
  DataGrid,
  type DataGridColumn,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  ProgressBar,
  Tabs,
} from "@/design-system";
import { runFunction } from "@/lib/functions";
import { useFunction } from "@/lib/useFunction";
import { invoke, isInTauri } from "@/lib/tauri";
import { toast } from "@/lib/toast";
import {
  copyManagedFileWithNativeDialog,
  saveTextWithNativeDialog,
} from "@/lib/file-pickers";
import { usePersistentString } from "./function-control-state";
import { Markdown } from "./notesfiles/markdown";
import {
  FILES_MAX_UPLOAD_BYTES,
  FILES_PREVIEW_CAP_CHARS,
  budgetTone,
  fileNameProblem,
  fileTypeLabel,
  formatBytes,
  parseCsvPreview,
  readFileAsBase64,
  budgetBytesFromSetting,
} from "./notesfiles/files-model";
import type { FunctionPaneProps } from "./registry-types";

interface FileRow {
  name: string;
  type: string;
  source: string;
  source_recorded: boolean;
  size_bytes: number;
  added: string;
  modified: string;
}

interface TrashItem {
  trash_name: string;
  name: string;
  source: string;
  trashed_at: string;
}

interface FilesListPayload {
  status?: string;
  rows: FileRow[];
  total_files: number;
  as_of: string;
  storage: {
    used_bytes: number;
    budget_bytes: number | null;
    used_pct: number | null;
    over_budget: boolean;
  };
  trash: { count: number; items: TrashItem[] };
  source_counts: Record<string, number>;
  unrecorded_files: number;
  types: string[];
}

interface FilePreviewPayload {
  status?: string;
  reason?: string;
  row?: FileRow;
  binary: boolean;
  empty: boolean;
  truncated: boolean;
  text: string | null;
  total_bytes: number;
  notice: string | null;
}

type FilesTab = "files" | "trash";

const BUDGET_KEY = "showme.FILES.budget_mb";
const CHIP = {
  border: "1px solid var(--border-subtle)",
  borderRadius: 4,
  background: "var(--surface-2)",
  color: "var(--text-primary)",
  padding: "3px 9px",
  fontSize: "var(--font-size-xs, 12px)",
  cursor: "pointer",
  font: "inherit",
} as const;
const INPUT = {
  background: "var(--surface-1)",
  color: "var(--text-primary)",
  border: "1px solid var(--border-subtle)",
  borderRadius: 4,
  padding: "5px 8px",
  font: "inherit",
} as const;
const MUTED = { fontSize: "var(--font-size-xs, 12px)", color: "var(--text-mute)" } as const;

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName)
  );
}

/** The last part of a path, for either Windows or POSIX separators. */
function baseName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

function formatWhen(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

export function FILESPane(_props: FunctionPaneProps) {
  const [tab, setTab] = useState<FilesTab>("files");
  const [q, setQ] = useState("");
  const [typeFilter, setTypeFilter] = useState("all");
  const [sourceFilter, setSourceFilter] = useState("all");
  const [budgetText, setBudgetText] = usePersistentString(BUDGET_KEY, "");
  const [checked, setChecked] = useState<Set<string>>(() => new Set());
  const [previewName, setPreviewName] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveName, setSaveName] = useState("");
  const [saveContent, setSaveContent] = useState("");
  const [confirmDeleteNames, setConfirmDeleteNames] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const fileInput = useRef<HTMLInputElement | null>(null);

  const budgetBytes = budgetBytesFromSetting(budgetText);
  const listParams = useMemo(
    () => ({
      action: "list",
      q,
      type: typeFilter,
      source: sourceFilter,
      ...(budgetText.trim() ? { budget_mb: budgetText.trim() } : {}),
    }),
    [q, typeFilter, sourceFilter, budgetText],
  );
  const list = useFunction<FilesListPayload>({ code: "FILES", params: listParams });
  const payload = list.data?.data;
  const rows = useMemo(() => payload?.rows ?? [], [payload]);
  const trashItems = payload?.trash.items ?? [];
  const selectedRows = rows.filter((r) => checked.has(r.name));

  const preview = useFunction<FilePreviewPayload>({
    code: "FILES",
    params: { action: "preview", name: previewName ?? "" },
    enabled: previewName != null,
  });
  const previewData = previewName ? preview.data?.data : undefined;

  const csv = useMemo(() => {
    const isCsv = previewData?.row?.type === "csv" && previewData.text;
    return isCsv && previewData.text ? parseCsvPreview(previewData.text) : null;
  }, [previewData]);

  async function call(params: Record<string, unknown>): Promise<FileRow | null | "failed"> {
    setBusy(true);
    try {
      const result = await runFunction<{
        status?: string;
        reason?: string;
        row?: FileRow;
        failed?: unknown[];
      }>("FILES", {
        params,
        timeoutMs: 30_000,
      });
      const data = result.data;
      if (!data || data.status === "input_error" || data.status === "write_error") {
        toast.error(data?.reason ?? "The file operation did not complete.");
        return "failed";
      }
      list.refetch();
      return data.row ?? null;
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "The file operation did not complete.",
      );
      return "failed";
    } finally {
      setBusy(false);
    }
  }

  /** Uploads every chosen file in turn; each one is refused on its own if it has a problem. */
  async function onUpload(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.target.files ?? []);
    event.target.value = "";
    let stored = 0;
    let last: string | null = null;
    for (const file of files) {
      const problem = fileNameProblem(file.name);
      if (problem) {
        toast.error(`${file.name}: ${problem}`);
        continue;
      }
      if (file.size > FILES_MAX_UPLOAD_BYTES) {
        toast.error(
          `${file.name} is larger than the ${FILES_MAX_UPLOAD_BYTES / (1024 * 1024)} MB upload limit.`,
        );
        continue;
      }
      try {
        const content = await readFileAsBase64(file);
        const row = await call({
          action: "upload",
          name: file.name,
          content,
          encoding: "base64",
        });
        if (row && row !== "failed") {
          stored += 1;
          last = row.name;
        }
      } catch (err) {
        toast.error(
          err instanceof Error ? `${file.name}: ${err.message}` : `${file.name} could not be uploaded.`,
        );
      }
    }
    if (last && stored > 0) {
      toast.success(
        stored === 1 ? `Stored ${last} (source UPLOAD)` : `Stored ${stored} files (source UPLOAD)`,
      );
      setPreviewName(last);
    }
  }

  /**
   * Save As in the desktop app: the native save dialog picks the place and the Rust side writes
   * the bytes atomically. The saved text is also recorded in the managed store (source SAVE_AS),
   * so the file is listed here too; a failure to record it is reported without undoing the save.
   */
  async function saveAsNative() {
    setBusy(true);
    try {
      const outcome = await saveTextWithNativeDialog(saveName, saveContent);
      if (outcome.status === "cancelled") return;
      if (outcome.status !== "saved") {
        toast.error(outcome.status === "failed" ? outcome.message : outcome.reason);
        return;
      }
      const savedName = baseName(outcome.path);
      const content = saveContent;
      setSaveOpen(false);
      setSaveName("");
      setSaveContent("");
      toast.success(`Saved ${savedName}`);
      try {
        const recorded = await runFunction<{ status?: string; row?: FileRow; reason?: string }>(
          "FILES",
          { params: { action: "save_as", name: savedName, content, encoding: "text" }, timeoutMs: 30_000 },
        );
        if (recorded.data?.row) {
          setPreviewName(recorded.data.row.name);
          list.refetch();
        } else {
          toast.warn(
            `Saved ${savedName}, but its copy could not be listed in FILES: ${recorded.data?.reason ?? "unknown reason"}`,
          );
        }
      } catch (err) {
        toast.warn(
          `Saved ${savedName}, but its copy could not be listed in FILES: ${err instanceof Error ? err.message : "unknown reason"}`,
        );
      }
    } finally {
      setBusy(false);
    }
  }

  /** Opens or reveals a managed file on disk. The path comes from the backend, which checks the name. */
  async function resolveOnDisk(name: string): Promise<string | null> {
    try {
      const result = await runFunction<{ status?: string; path?: string; reason?: string }>(
        "FILES",
        { params: { action: "resolve", name }, timeoutMs: 30_000 },
      );
      const data = result.data;
      if (!data || data.status !== "ok" || !data.path) {
        toast.error(data?.reason ?? `${name} could not be found on disk.`);
        return null;
      }
      return data.path;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : `${name} could not be found on disk.`);
      return null;
    }
  }

  async function openOnDisk(name: string, mode: "open" | "reveal") {
    const path = await resolveOnDisk(name);
    if (!path) return;
    try {
      await invoke(mode === "open" ? "open_path" : "reveal_path", { path });
    } catch (err) {
      const detail = err instanceof Error ? err.message : typeof err === "string" ? err : "";
      const what = mode === "open" ? "could not be opened" : "could not be shown in its folder";
      toast.error(`${name} ${what}${detail ? ` (${detail})` : "."}`);
    }
  }

  async function saveCopyOnDisk(name: string) {
    const path = await resolveOnDisk(name);
    if (!path) return;
    const outcome = await copyManagedFileWithNativeDialog(path, `copy-of-${name}`);
    if (outcome.status === "saved") toast.success(`Copied ${name} to ${baseName(outcome.path)}`);
    else if (outcome.status === "failed") toast.error(outcome.message);
    else if (outcome.status === "unavailable") toast.error(outcome.reason);
  }

  async function submitSaveAs() {
    const problem = fileNameProblem(saveName);
    if (problem) {
      toast.error(problem);
      return;
    }
    if (isInTauri()) {
      await saveAsNative();
      return;
    }
    const row = await call({
      action: "save_as",
      name: saveName,
      content: saveContent,
      encoding: "text",
    });
    if (row && row !== "failed") {
      toast.success(`Saved ${row.name} (source SAVE_AS)`);
      setSaveOpen(false);
      setSaveName("");
      setSaveContent("");
      setPreviewName(row.name);
    }
  }

  async function submitRename(from: string) {
    const to = renameValue.trim();
    const problem = fileNameProblem(to);
    if (problem) {
      toast.error(problem);
      return;
    }
    const result = await call({ action: "rename", name: from, new_name: to });
    if (result !== "failed") {
      setRenaming(null);
      setChecked(new Set());
      setPreviewName(to);
    }
  }

  async function deleteNames(names: string[]) {
    setConfirmDeleteNames(null);
    setBusy(true);
    try {
      const result = await runFunction<{
        status?: string;
        reason?: string;
        deleted?: string[];
        failed?: { name: string; reason: string }[];
      }>("FILES", { params: { action: "delete", names }, timeoutMs: 30_000 });
      const data = result.data;
      if (!data || data.status === "input_error" || data.status === "write_error") {
        toast.error(data?.reason ?? "The files were not moved to the trash.");
        return;
      }
      // Report what actually moved: the backend can move some names and refuse others.
      const deleted = data.deleted ?? [];
      const failed = data.failed ?? [];
      setChecked(new Set());
      if (previewName && deleted.includes(previewName)) setPreviewName(null);
      list.refetch();
      if (deleted.length === 0) {
        toast.error(
          failed[0]
            ? `No file was moved: ${failed[0].name} ${failed[0].reason}.`
            : "No file was moved to the trash.",
        );
      } else if (failed.length > 0) {
        toast.warn(
          `Moved ${deleted.length} to the trash; ${failed.length} could not be moved (${failed[0]!.name}: ${failed[0]!.reason}).`,
        );
      } else {
        toast.success(
          `Moved ${deleted.length} ${deleted.length === 1 ? "file" : "files"} to the trash`,
        );
      }
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "The files were not moved to the trash.",
      );
    } finally {
      setBusy(false);
    }
  }

  async function restore(trashName: string) {
    const result = await call({ action: "restore", trash_name: trashName });
    if (result !== "failed") toast.success("File restored");
  }

  function toggleChecked(name: string) {
    setChecked((current) => {
      const next = new Set(current);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (isEditableTarget(event.target) || tab !== "files") return;
    if (event.key === "F2" && selectedRows.length === 1) {
      event.preventDefault();
      setRenaming(selectedRows[0]!.name);
      setRenameValue(selectedRows[0]!.name);
    } else if (event.key === "Enter" && selectedRows.length === 1) {
      event.preventDefault();
      setPreviewName(selectedRows[0]!.name);
      setRenaming(null);
    } else if (event.key === "Delete" && selectedRows.length > 0) {
      event.preventDefault();
      setConfirmDeleteNames(selectedRows.map((r) => r.name));
    } else if (
      previewName != null &&
      isInTauri() &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      /^[olc]$/i.test(event.key)
    ) {
      // Desktop-only file actions on the previewed file: O opens, L shows in folder, C saves a copy.
      event.preventDefault();
      const key = event.key.toLowerCase();
      if (key === "o") void openOnDisk(previewName, "open");
      else if (key === "l") void openOnDisk(previewName, "reveal");
      else void saveCopyOnDisk(previewName);
    }
  }

  const columns: DataGridColumn<FileRow>[] = [
    {
      key: "select",
      header: "",
      width: 28,
      render: (row) => (
        <input
          type="checkbox"
          aria-label={`Select ${row.name}`}
          checked={checked.has(row.name)}
          onClick={(e) => e.stopPropagation()}
          onChange={() => toggleChecked(row.name)}
        />
      ),
    },
    {
      key: "name",
      header: "Name",
      width: "38%",
      render: (row) =>
        renaming === row.name ? (
          <input
            aria-label="New file name"
            autoFocus
            value={renameValue}
            onClick={(e) => e.stopPropagation()}
            onChange={(e) => setRenameValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void submitRename(row.name);
              if (e.key === "Escape") setRenaming(null);
            }}
            style={INPUT}
          />
        ) : (
          row.name
        ),
    },
    { key: "type", header: "Type", width: "10%", render: (row) => fileTypeLabel(row.type) },
    {
      key: "source",
      header: "Source",
      width: "16%",
      render: (row) => (
        <Pill tone={row.source === "UNKNOWN" ? "muted" : "accent"}>{row.source}</Pill>
      ),
    },
    {
      key: "size_bytes",
      header: "Size",
      width: "12%",
      align: "right",
      numeric: true,
      render: (row) => formatBytes(row.size_bytes),
    },
    {
      key: "added",
      header: "Added",
      width: "22%",
      align: "right",
      numeric: true,
      render: (row) => formatWhen(row.added),
    },
  ];

  const trashColumns: DataGridColumn<TrashItem>[] = [
    { key: "name", header: "Name", width: "40%", render: (row) => row.name },
    { key: "source", header: "Source", width: "20%", render: (row) => row.source },
    {
      key: "trashed_at",
      header: "Moved to trash",
      width: "25%",
      align: "right",
      numeric: true,
      render: (row) => formatWhen(row.trashed_at),
    },
    {
      key: "restore",
      header: "",
      width: "15%",
      align: "right",
      render: (row) => (
        <button
          type="button"
          style={CHIP}
          onClick={() => void restore(row.trash_name)}
          disabled={busy}
        >
          Restore
        </button>
      ),
    },
  ];

  const storage = payload?.storage;
  const pct = storage?.used_pct ?? null;
  const tone = budgetTone(pct);
  const trashCount = payload?.trash.count ?? 0;
  const desktop = isInTauri();
  const openFolderAvailable = desktop;

  return (
    <Pane>
      <PaneHeader
        code="FILES"
        title="File Manager"
        subtitle="Files stored by showMe on this device"
        trailing={
          <div style={{ display: "flex", gap: 6 }}>
            <button
              type="button"
              style={CHIP}
              onClick={() => fileInput.current?.click()}
              disabled={busy}
            >
              Upload
            </button>
            <button
              type="button"
              style={CHIP}
              onClick={() => {
                setSaveOpen(true);
                setSaveName(saveName || "untitled.txt");
              }}
              disabled={busy}
            >
              Save as
            </button>
            <button
              type="button"
              style={CHIP}
              disabled={!openFolderAvailable}
              title={
                openFolderAvailable
                  ? "Open the app data folder"
                  : "Available in the desktop app"
              }
              onClick={() =>
                void invoke("open_data_folder").catch(() =>
                  toast.error("The data folder could not be opened."),
                )
              }
            >
              Open data folder
            </button>
            <input
              ref={fileInput}
              type="file"
              aria-label="Upload file"
              multiple
              onChange={(e) => void onUpload(e)}
              style={{ display: "none" }}
            />
          </div>
        }
      />
      <PaneBody style={{ padding: 0 }}>
        <div
          onKeyDown={onKeyDown}
          style={{
            display: "grid",
            gridTemplateColumns: "minmax(0, 1fr) minmax(240px, 0.8fr)",
            height: "100%",
            minHeight: 0,
          }}
        >
          <section
            aria-label="Managed files"
            style={{
              display: "grid",
              gridTemplateRows: "auto auto minmax(0, 1fr)",
              minHeight: 0,
              borderRight: "1px solid var(--border-subtle)",
            }}
          >
            <div
              style={{
                padding: "8px 10px",
                display: "flex",
                gap: 8,
                flexWrap: "wrap",
                alignItems: "center",
              }}
            >
              <Tabs
                items={[
                  { id: "files", label: "Files", badge: rows.length },
                  { id: "trash", label: "Trash", badge: trashCount },
                ]}
                active={tab}
                onChange={(id) => setTab(id as FilesTab)}
                variant="segmented"
                ariaLabel="File views"
              />
              {tab === "files" ? (
                <>
                  <input
                    type="search"
                    aria-label="Search files"
                    placeholder="Search names"
                    value={q}
                    onChange={(e) => setQ(e.target.value)}
                    style={{ ...INPUT, minWidth: 140 }}
                  />
                  <select
                    aria-label="Filter by type"
                    value={typeFilter}
                    onChange={(e) => setTypeFilter(e.target.value)}
                    style={INPUT}
                  >
                    <option value="all">All types</option>
                    {(payload?.types ?? []).map((t) => (
                      <option key={t} value={t}>
                        {fileTypeLabel(t)}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="Filter by source"
                    value={sourceFilter}
                    onChange={(e) => setSourceFilter(e.target.value)}
                    style={INPUT}
                  >
                    <option value="all">All sources</option>
                    <option value="NOTE">NOTE</option>
                    <option value="SAVE_AS">SAVE_AS</option>
                    <option value="UPLOAD">UPLOAD</option>
                    <option value="SHEET">SHEET</option>
                    <option value="UNKNOWN">UNKNOWN</option>
                  </select>
                </>
              ) : null}
            </div>
            <div
              style={{
                padding: "0 10px 8px",
                display: "flex",
                gap: 8,
                alignItems: "center",
                flexWrap: "wrap",
              }}
            >
              {tab === "files" ? (
                <>
                  <button
                    type="button"
                    style={CHIP}
                    disabled={selectedRows.length !== 1 || busy}
                    onClick={() => {
                      setRenaming(selectedRows[0]?.name ?? null);
                      setRenameValue(selectedRows[0]?.name ?? "");
                    }}
                  >
                    Rename (F2)
                  </button>
                  <button
                    type="button"
                    style={{ ...CHIP, color: "var(--negative)" }}
                    disabled={selectedRows.length === 0 || busy}
                    onClick={() => setConfirmDeleteNames(selectedRows.map((r) => r.name))}
                  >
                    Move to trash (Del)
                  </button>
                  <span style={MUTED}>{selectedRows.length} selected</span>
                </>
              ) : (
                <span style={MUTED}>
                  Items here can be restored. Empty the folder from the file system when you
                  no longer need them.
                </span>
              )}
            </div>
            <div style={{ minHeight: 0, overflow: "auto" }}>
              {tab === "files" ? (
                list.state === "ok" && rows.length === 0 ? (
                  <Empty
                    title={
                      payload?.total_files
                        ? "No files match these filters"
                        : "No files stored yet"
                    }
                    body="Notes you export, copies you save and files you upload appear here."
                    action={
                      <button
                        type="button"
                        style={CHIP}
                        onClick={() => fileInput.current?.click()}
                      >
                        Upload a file
                      </button>
                    }
                  />
                ) : (
                  <DataGrid
                    ariaLabel="Managed files"
                    columns={columns}
                    rows={rows}
                    rowKey={(row) => row.name}
                    onRowClick={(row) => {
                      setPreviewName(row.name);
                      setRenaming(null);
                    }}
                    rowClassName={(row) =>
                      row.name === previewName ? "is-selected" : undefined
                    }
                    density="compact"
                  />
                )
              ) : trashItems.length === 0 ? (
                <Empty
                  title="Trash is empty"
                  body="Files you move to the trash stay here until you restore them."
                />
              ) : (
                <DataGrid
                  ariaLabel="Trash"
                  columns={trashColumns}
                  rows={trashItems}
                  rowKey={(row) => row.trash_name}
                  density="compact"
                />
              )}
            </div>
          </section>
          <aside
            aria-label="File preview"
            style={{
              padding: 10,
              minHeight: 0,
              overflow: "auto",
              display: "grid",
              gap: 10,
              alignContent: "start",
            }}
          >
            {saveOpen ? (
              <div style={{ display: "grid", gap: 6 }}>
                <strong style={{ fontSize: "var(--font-size-sm, 13px)" }}>
                  Save as text file
                </strong>
                <input
                  aria-label="New file name for save as"
                  value={saveName}
                  onChange={(e) => setSaveName(e.target.value)}
                  style={INPUT}
                />
                <textarea
                  aria-label="File content"
                  value={saveContent}
                  onChange={(e) => setSaveContent(e.target.value)}
                  rows={6}
                  style={{ ...INPUT, fontFamily: "JetBrains Mono, monospace" }}
                />
                <div style={{ display: "flex", gap: 6 }}>
                  <button
                    type="button"
                    style={CHIP}
                    onClick={() => void submitSaveAs()}
                    disabled={busy}
                  >
                    Save
                  </button>
                  <button type="button" style={CHIP} onClick={() => setSaveOpen(false)}>
                    Close
                  </button>
                </div>
              </div>
            ) : null}
            {previewName == null ? (
              <div style={MUTED}>
                Select a file to preview it. Previews show the first 65,536 characters.
              </div>
            ) : preview.state === "error" || (previewData && !previewData.row) ? (
              <Empty
                title="Preview unavailable"
                body={
                  previewData?.reason ??
                  "The file could not be read. It may have been moved."
                }
              />
            ) : previewData?.row ? (
              <>
                <div style={{ display: "grid", gap: 4 }}>
                  <strong style={{ wordBreak: "break-all" }}>{previewData.row.name}</strong>
                  <span style={MUTED}>
                    {fileTypeLabel(previewData.row.type)} · source {previewData.row.source}{" "}
                    · {formatBytes(previewData.row.size_bytes)} · modified{" "}
                    {formatWhen(previewData.row.modified)}
                  </span>
                </div>
                {previewData.notice ? (
                  <div role="status" style={{ ...MUTED, color: "var(--warn)" }}>
                    {previewData.notice}
                  </div>
                ) : null}
                {previewData.row.type === "md" && previewData.text ? (
                  <div
                    style={{
                      maxHeight: "40vh",
                      overflow: "auto",
                      borderTop: "1px dashed var(--border-subtle)",
                      paddingTop: 8,
                    }}
                  >
                    <Markdown source={previewData.text} />
                  </div>
                ) : csv ? (
                  <DataGrid
                    ariaLabel="CSV preview"
                    columns={csv.header.map((h, i) => ({
                      key: `c${i}`,
                      header: h || `col ${i + 1}`,
                      render: (row: string[]) => row[i] ?? "",
                    }))}
                    rows={csv.rows}
                    rowKey={(_row, i) => i}
                    density="compact"
                    empty={<span style={MUTED}>No rows</span>}
                  />
                ) : previewData.text ? (
                  <pre
                    aria-label="File text"
                    style={{
                      margin: 0,
                      maxHeight: "40vh",
                      overflow: "auto",
                      whiteSpace: "pre-wrap",
                      fontFamily: "JetBrains Mono, monospace",
                      fontSize: "var(--font-size-xs, 12px)",
                      color: "var(--text-primary)",
                    }}
                  >
                    {previewData.text}
                  </pre>
                ) : null}
                {previewData.truncated ? (
                  <span style={MUTED}>
                    Showing {FILES_PREVIEW_CAP_CHARS.toLocaleString("en-US")} characters of{" "}
                    {formatBytes(previewData.total_bytes)}.
                  </span>
                ) : null}
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <button
                    type="button"
                    style={CHIP}
                    disabled={!desktop}
                    title={desktop ? "Open with the default application (O)" : "Available in the desktop app"}
                    onClick={() => void openOnDisk(previewData.row!.name, "open")}
                  >
                    Open
                  </button>
                  <button
                    type="button"
                    style={CHIP}
                    disabled={!desktop}
                    title={desktop ? "Show the file in its folder (L)" : "Available in the desktop app"}
                    onClick={() => void openOnDisk(previewData.row!.name, "reveal")}
                  >
                    Show in folder
                  </button>
                  <button
                    type="button"
                    style={CHIP}
                    onClick={() => {
                      if (desktop) {
                        void saveCopyOnDisk(previewData.row!.name);
                        return;
                      }
                      setSaveOpen(true);
                      setSaveName(`copy-of-${previewData.row!.name}`);
                      setSaveContent(previewData.text ?? "");
                    }}
                    disabled={
                      !desktop && (previewData.binary || previewData.empty || previewData.truncated)
                    }
                    title={
                      desktop
                        ? "Save a byte-for-byte copy with the native save dialog (C)"
                        : previewData.truncated
                          ? "Copies are not made from a capped preview"
                          : undefined
                    }
                  >
                    Save a copy
                  </button>
                </div>
              </>
            ) : (
              <div style={MUTED}>Loading preview…</div>
            )}
          </aside>
        </div>
      </PaneBody>
      <PaneFooter>
        <div style={{ display: "grid", gap: 4, width: "100%" }}>
          <span style={MUTED}>
            Source: managed file store · as of {formatWhen(payload?.as_of)} ·{" "}
            {payload?.total_files ?? 0} files
            {payload && payload.unrecorded_files > 0
              ? ` · ${payload.unrecorded_files} without a recorded source`
              : ""}
          </span>
          {storage ? (
            <div
              style={{
                display: "grid",
                gridTemplateColumns: "minmax(0, 1fr) auto auto",
                gap: 8,
                alignItems: "center",
              }}
            >
              {budgetBytes != null && pct != null ? (
                <ProgressBar
                  value={Math.min(pct, 100)}
                  height={10}
                  label={`${Math.round(pct)}%`}
                  ariaLabel="Storage used against the budget"
                />
              ) : (
                <span style={MUTED}>
                  No budget set. Storage used: {formatBytes(storage.used_bytes)}.
                </span>
              )}
              <label style={{ ...MUTED, display: "flex", gap: 4, alignItems: "center" }}>
                Budget (MB, guideline)
                <input
                  aria-label="Storage budget in MB"
                  value={budgetText}
                  onChange={(e) => setBudgetText(e.target.value)}
                  placeholder="not set"
                  style={{ ...INPUT, width: 88, fontVariantNumeric: "tabular-nums" }}
                />
              </label>
              <Pill
                tone={tone === "warn" ? "warn" : tone === "positive" ? "positive" : "muted"}
              >
                {budgetBytes != null
                  ? `${formatBytes(storage.used_bytes)} of ${formatBytes(budgetBytes)}`
                  : formatBytes(storage.used_bytes)}
              </Pill>
            </div>
          ) : null}
        </div>
      </PaneFooter>
      <ConfirmDialog
        open={confirmDeleteNames != null}
        title={`Move ${confirmDeleteNames?.length ?? 0} ${confirmDeleteNames?.length === 1 ? "file" : "files"} to the trash?`}
        body="You can restore them from the Trash tab. They are not deleted permanently."
        confirmLabel="Move to trash"
        destructive
        busy={busy}
        onConfirm={() => confirmDeleteNames && void deleteNames(confirmDeleteNames)}
        onCancel={() => setConfirmDeleteNames(null)}
      />
    </Pane>
  );
}

export default FILESPane;
