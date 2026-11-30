/**
 * Named-portfolio switcher for the PORT pane.
 *
 * The switcher picks which book PORT values: the default broker book, or one
 * manual named portfolio stored locally. "Portfolio tools" (collapsed by
 * default) holds create, rename, delete, a dry-run import with a per-row
 * preview, export and the blank templates. Nothing opens as a modal.
 */
import { useCallback, useEffect, useState, type ChangeEvent } from "react";
import { DataGrid, Pill, type DataGridColumn } from "@/design-system";
import { confirmAction } from "@/lib/confirm";
import { NamedCashPanel } from "./PORT.named-cash";
import {
  commitNamedImport,
  createNamedPortfolio,
  deleteNamedPortfolio,
  exportPath,
  fetchSidecarText,
  listNamedPortfolios,
  previewNamedImport,
  readFileText,
  renameNamedPortfolio,
  saveTextFile,
  STATUS_LABEL,
  STATUS_TONE,
  templatePath,
  updatedLabel,
  type CommitResult,
  type ImportFormat,
  type ImportKind,
  type ImportMode,
  type ImportPreview,
  type NamedPortfolio,
  type PreviewRow,
} from "./PORT.named-portfolios-model";

export interface NamedPortfolioPanelProps {
  activeId: string | null;
  onSelect: (id: string | null) => void;
  /** Called when the book's cash or holdings change, so PORT re-values it. */
  onBookChanged?: () => void;
}

const PREVIEW_COLUMNS: DataGridColumn<PreviewRow>[] = [
  {
    key: "row",
    header: "Row",
    align: "right",
    numeric: true,
    render: (r) => String(r.row),
  },
  {
    key: "kind",
    header: "Section",
    render: (r) => (r.kind === "position" ? "Position" : "Ledger"),
  },
  { key: "symbol", header: "Symbol", render: (r) => r.symbol ?? "—" },
  {
    key: "status",
    header: "Result",
    render: (r) => (
      <Pill tone={STATUS_TONE[r.status]} variant="soft" withDot={false}>
        {STATUS_LABEL[r.status]}
      </Pill>
    ),
  },
  {
    key: "messages",
    header: "Details",
    sortable: false,
    render: (r) => (r.messages.length > 0 ? r.messages.join("; ") : "—"),
  },
];

function slugName(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "portfolio"
  );
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : "The request failed.";
}

export function NamedPortfolioPanel({ activeId, onSelect, onBookChanged }: NamedPortfolioPanelProps) {
  const [portfolios, setPortfolios] = useState<NamedPortfolio[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [renameDraft, setRenameDraft] = useState("");
  const [format, setFormat] = useState<ImportFormat>("json");
  const [kind, setKind] = useState<ImportKind>("positions");
  const [mode, setMode] = useState<ImportMode>("merge");
  const [text, setText] = useState("");
  const [fileName, setFileName] = useState<string | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [committed, setCommitted] = useState<CommitResult["written"] | null>(null);
  const [busy, setBusy] = useState(false);

  const active = portfolios?.find((p) => p.id === activeId) ?? null;

  const reload = useCallback(async () => {
    try {
      setPortfolios(await listNamedPortfolios());
      setLoadError(null);
    } catch (err) {
      setLoadError(errorText(err));
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    setRenameDraft(active?.name ?? "");
    setPreview(null);
    setCommitted(null);
  }, [active?.id, active?.name]);

  // A stored selection that no longer exists falls back to the default book.
  useEffect(() => {
    if (portfolios && activeId && !portfolios.some((p) => p.id === activeId))
      onSelect(null);
  }, [portfolios, activeId, onSelect]);

  const onPickFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const body = await readFileText(file);
      setText(body);
      setFileName(file.name);
      setFormat(/\.csv$/i.test(file.name) ? "csv" : "json");
      setPreview(null);
      setCommitted(null);
    } catch (err) {
      setMessage(errorText(err));
    }
  };

  const createPortfolio = async () => {
    const name = newName.trim();
    if (!name) {
      setMessage("Enter a name for the new portfolio.");
      return;
    }
    setBusy(true);
    try {
      const created = await createNamedPortfolio(name);
      setNewName("");
      await reload();
      onSelect(created.id);
      setMessage(`Created ${created.name}.`);
    } catch (err) {
      setMessage(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const renamePortfolio = async () => {
    if (!active) return;
    const name = renameDraft.trim();
    if (!name || name === active.name) return;
    setBusy(true);
    try {
      await renameNamedPortfolio(active.id, name);
      await reload();
      setMessage(`Renamed to ${name}.`);
    } catch (err) {
      setMessage(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const deletePortfolio = async () => {
    if (!active) return;
    const ok = await confirmAction({
      title: `Delete ${active.name}?`,
      body: `Its ${active.position_count ?? 0} position(s) and ${active.ledger_count ?? 0} ledger row(s) are removed from this machine. This cannot be undone.`,
      primary: "Delete portfolio",
      destructive: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      await deleteNamedPortfolio(active.id);
      onSelect(null);
      await reload();
      setMessage(`Deleted ${active.name}.`);
    } catch (err) {
      setMessage(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const request = () => ({ format, kind, mode, text });

  const runPreview = async () => {
    if (!active) return;
    if (!text.trim()) {
      setMessage("Choose a file or paste a document first.");
      return;
    }
    setBusy(true);
    setCommitted(null);
    try {
      setPreview(await previewNamedImport(active.id, request()));
      setMessage(null);
    } catch (err) {
      setPreview(null);
      setMessage(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const runCommit = async () => {
    if (!active || !preview) return;
    if (mode === "replace") {
      const ok = await confirmAction({
        title: `Replace the contents of ${active.name}?`,
        body: "Existing positions and ledger rows in this portfolio are cleared before the file is written.",
        primary: "Replace",
        destructive: true,
      });
      if (!ok) return;
    }
    setBusy(true);
    try {
      const result = await commitNamedImport(active.id, request());
      setCommitted(result.written);
      setPreview(result.preview);
      await reload();
      setMessage(
        `Imported ${result.written.positions_written} position(s) into ${active.name}.`,
      );
    } catch (err) {
      setMessage(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const download = async (path: string, filename: string, mime: string) => {
    try {
      const body = await fetchSidecarText(path);
      if (!saveTextFile(filename, mime, body))
        setMessage("This environment cannot save files.");
    } catch (err) {
      setMessage(errorText(err));
    }
  };

  const exportTo = (format: ImportFormat, section: ImportKind) => {
    if (!active) return;
    const base = slugName(active.name);
    if (format === "json") {
      void download(
        exportPath(active.id, "json", section),
        `${base}.json`,
        "application/json",
      );
    } else {
      void download(
        exportPath(active.id, "csv", section),
        `${base}-${section}.csv`,
        "text/csv",
      );
    }
  };

  const writable = preview ? preview.counts.ok + preview.counts.warning : 0;
  const writeLabel = preview
    ? `Import ${preview.would_write.positions + preview.would_write.ledger} row(s)`
    : "Import";

  return (
    <section
      aria-label="Named portfolios"
      className="port-named"
      style={{ display: "grid", gap: 8, padding: "8px 0" }}
    >
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 8,
          alignItems: "center",
          fontSize: 12,
        }}
      >
        <label style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
          <span>Portfolio</span>
          <select
            aria-label="Portfolio view"
            value={active ? active.id : ""}
            onChange={(e) => onSelect(e.target.value || null)}
          >
            <option value="">Default book (broker accounts)</option>
            {(portfolios ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
          style={{ fontSize: 12 }}
        >
          {open ? "Hide portfolio tools" : "Portfolio tools"}
        </button>
        {loadError ? (
          <span role="alert" style={{ color: "var(--negative)" }}>
            Named portfolios unavailable: {loadError}
          </span>
        ) : null}
        {active ? (
          <span style={{ color: "var(--text-mute)" }}>
            Manual book, updated {updatedLabel(active.updated)}. Broker accounts are not
            included.
          </span>
        ) : null}
      </div>

      {message ? (
        <p role="status" style={{ margin: 0, fontSize: 12, color: "var(--text-mute)" }}>
          {message}
        </p>
      ) : null}

      {open ? (
        <div style={{ display: "grid", gap: 14, fontSize: 12 }}>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "end" }}>
            <label style={{ display: "grid", gap: 4 }}>
              <span>New portfolio</span>
              <input
                aria-label="New portfolio name"
                type="text"
                maxLength={64}
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void createPortfolio();
                }}
              />
            </label>
            <button type="button" onClick={() => void createPortfolio()} disabled={busy}>
              Create
            </button>
          </div>

          {active ? (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "end" }}>
              <label style={{ display: "grid", gap: 4 }}>
                <span>Rename {active.name}</span>
                <input
                  aria-label="Rename portfolio"
                  type="text"
                  maxLength={64}
                  value={renameDraft}
                  onChange={(e) => setRenameDraft(e.target.value)}
                />
              </label>
              <button type="button" onClick={() => void renamePortfolio()} disabled={busy}>
                Rename
              </button>
              <button type="button" onClick={() => void deletePortfolio()} disabled={busy}>
                Delete portfolio
              </button>
            </div>
          ) : (
            <p style={{ margin: 0, color: "var(--text-mute)" }}>
              Select a named portfolio to rename, delete, import into or export it.
            </p>
          )}

          {active ? (
            <NamedCashPanel
              portfolioId={active.id}
              baseCcy={active.base_ccy}
              onChanged={onBookChanged}
            />
          ) : null}

          <fieldset
            disabled={!active || busy}
            style={{
              display: "grid",
              gap: 8,
              border: "1px solid var(--border-subtle)",
              padding: 10,
            }}
          >
            <legend>Import</legend>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "end" }}>
              <label style={{ display: "grid", gap: 4 }}>
                <span>Format</span>
                <select
                  aria-label="Import format"
                  value={format}
                  onChange={(e) => {
                    setFormat(e.target.value as ImportFormat);
                    setPreview(null);
                    setCommitted(null);
                  }}
                >
                  <option value="json">JSON</option>
                  <option value="csv">CSV</option>
                </select>
              </label>
              <label style={{ display: "grid", gap: 4 }}>
                <span>CSV section</span>
                <select
                  aria-label="Import section"
                  value={kind}
                  onChange={(e) => {
                    setKind(e.target.value as ImportKind);
                    setPreview(null);
                    setCommitted(null);
                  }}
                  disabled={format !== "csv"}
                >
                  <option value="positions">Positions</option>
                  <option value="ledger">Ledger</option>
                </select>
              </label>
              <label style={{ display: "grid", gap: 4 }}>
                <span>Mode</span>
                <select
                  aria-label="Import mode"
                  value={mode}
                  onChange={(e) => {
                    setMode(e.target.value as ImportMode);
                    setPreview(null);
                    setCommitted(null);
                  }}
                >
                  <option value="merge">Merge into this portfolio</option>
                  <option value="replace">Replace its contents</option>
                </select>
              </label>
              <label style={{ display: "grid", gap: 4 }}>
                <span>File</span>
                <input
                  aria-label="Import file"
                  type="file"
                  accept=".json,.csv,application/json,text/csv"
                  onChange={(e) => void onPickFile(e)}
                />
              </label>
            </div>
            <label style={{ display: "grid", gap: 4 }}>
              <span>{fileName ? `Loaded ${fileName}` : "Or paste the document"}</span>
              <textarea
                aria-label="Import text"
                rows={5}
                value={text}
                onChange={(e) => {
                  setText(e.target.value);
                  setPreview(null);
                }}
                style={{ fontFamily: "var(--font-mono, monospace)", fontSize: 12 }}
              />
            </label>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <button
                type="button"
                onClick={() => void runPreview()}
                disabled={busy || !text.trim()}
              >
                Preview import
              </button>
              <button
                type="button"
                onClick={() => void runCommit()}
                disabled={busy || !preview || writable === 0}
              >
                {writeLabel}
              </button>
            </div>
            {preview ? (
              <div style={{ display: "grid", gap: 8 }} aria-label="Import preview">
                <p style={{ margin: 0 }}>
                  {preview.counts.ok} ready, {preview.counts.warning} with warnings,{" "}
                  {preview.counts.error} with errors. Writes {preview.would_write.positions}{" "}
                  position(s) and {preview.would_write.ledger} ledger row(s)
                  {mode === "replace"
                    ? ` after clearing ${preview.would_write.replaces_existing_positions} position(s) and ${preview.would_write.replaces_existing_ledger} ledger row(s)`
                    : ""}
                  .
                </p>
                {preview.warnings.map((w) => (
                  <p key={w} style={{ margin: 0, color: "var(--text-mute)" }}>
                    {w}
                  </p>
                ))}
                {committed ? (
                  <p role="status" style={{ margin: 0 }}>
                    Written: {committed.positions_written} position(s),{" "}
                    {committed.ledger_written} ledger row(s), {committed.ledger_skipped}{" "}
                    already present.
                  </p>
                ) : null}
                <DataGrid
                  ariaLabel="Import rows"
                  columns={PREVIEW_COLUMNS}
                  rows={preview.rows}
                  rowKey={(r) => `${r.kind}-${r.row}`}
                  empty="The document has no rows."
                />
              </div>
            ) : null}
          </fieldset>

          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <span style={{ color: "var(--text-mute)" }}>Export</span>
            <button
              type="button"
              disabled={!active || busy}
              onClick={() => exportTo("json", "positions")}
            >
              JSON (positions and ledger)
            </button>
            <button
              type="button"
              disabled={!active || busy}
              onClick={() => exportTo("csv", "positions")}
            >
              Positions CSV
            </button>
            <button
              type="button"
              disabled={!active || busy}
              onClick={() => exportTo("csv", "ledger")}
            >
              Ledger CSV
            </button>
            <span style={{ color: "var(--text-mute)", marginLeft: 8 }}>Blank template</span>
            <button
              type="button"
              onClick={() =>
                void download(
                  templatePath("json", "positions"),
                  "showme-portfolio-template.json",
                  "application/json",
                )
              }
            >
              Template JSON
            </button>
            <button
              type="button"
              onClick={() =>
                void download(
                  templatePath("csv", "positions"),
                  "showme-portfolio-positions-template.csv",
                  "text/csv",
                )
              }
            >
              Template positions CSV
            </button>
            <button
              type="button"
              onClick={() =>
                void download(
                  templatePath("csv", "ledger"),
                  "showme-portfolio-ledger-template.csv",
                  "text/csv",
                )
              }
            >
              Template ledger CSV
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

export default NamedPortfolioPanel;
