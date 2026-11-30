/**
 * RPT — Report Builder.
 *
 * A page canvas for research notes built from text, tables, charts and live
 * market figures. Blocks reorder with Up and Down, duplicate, delete and undo
 * (Ctrl+Z, Ctrl+Shift+Z). Reports save as JSON in the app data folder and reopen
 * unchanged. Export writes one self-contained HTML file; Print opens the system
 * print dialog on the same layout, so "Save as PDF" matches the preview.
 *
 * Layout: palette (add a component) | canvas (edit or preview) | side panel
 * (Properties, Templates, Reports). Nothing opens on its own: dialogs appear only
 * for an action the author asked for, such as discarding unsaved changes.
 *
 * Honesty: each data block states its source and as-of time. A block with no
 * function, or a source that failed, says so; nothing is filled with a sample or a
 * zero. Stat blocks hold what the author typed and are labelled that way.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import {
  ConfirmDialog,
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  StatusSection,
  Tabs,
} from "@/design-system";
import "./RPT.css";
import {
  BLOCK_CATALOG,
  blockLabel,
  boundCodes,
  createDocument,
  defaultIdFactory,
  documentFingerprint,
  duplicateBlock,
  findBlock,
  insertBlock,
  makeBlock,
  moveBlock,
  parseDocument,
  removeBlock,
  setTheme,
  setTitle,
  THEME_IDS,
  updateBlock,
  type Block,
  type BlockType,
  type IdFactory,
  type OutlineEntry,
  headingsOf,
  type ReportDocument,
  type ThemeId,
} from "@/report/model";
import {
  commit,
  canRedo,
  canUndo,
  createHistory,
  redo,
  reset,
  undo,
  type History,
} from "@/report/history";
import {
  buildFromTemplate,
  TEMPLATES,
  templateCodes,
  type ReportTemplate,
} from "@/report/templates";
import { themeFor, themeVariables, THEMES } from "@/report/themes";
import { buildReportHtml, type BlockSnapshot, type SnapshotMap } from "@/report/exportHtml";
import {
  createEmbedCache,
  embedRemoteImages,
  MAX_REMOTE_IMAGES,
  remoteImageSources,
} from "@/report/remoteImages";
import { captureChartCapture, countTooLarge, type ChartCapture } from "@/report/chartImages";
import { BlockView } from "@/report/BlockView";
import { PropsEditor } from "@/report/PropsEditor";
import {
  deleteReport,
  downloadText,
  listReports,
  loadReport,
  printHtml,
  reportFilename,
  saveReport,
  type SavedReportMeta,
} from "@/report/store";
import {
  readReportFileText,
  REPORT_FILE_EXTENSION,
  reportFileText,
} from "@/report/document-file";
import type { FunctionPaneProps } from "./registry-types";

type SideTab = "properties" | "templates" | "reports";
type Mode = "edit" | "preview";
type Notice = { tone: "ok" | "warn" | "error"; text: string } | null;
type Pending =
  | { kind: "new" }
  | { kind: "open"; id: string }
  | { kind: "file"; name: string; text: string; size: number }
  | { kind: "template"; template: ReportTemplate }
  | { kind: "delete"; meta: SavedReportMeta }
  | null;

interface ReportList {
  state: "idle" | "loading" | "ok" | "error";
  rows: SavedReportMeta[];
  skipped: number;
  error?: string;
}

const TYPED_TARGETS = /^(INPUT|TEXTAREA|SELECT)$/;

export function RPTPane({ code }: FunctionPaneProps) {
  const [idFactory] = useState<IdFactory>(() => defaultIdFactory());
  const [hist, setHist] = useState<History<ReportDocument>>(() =>
    createHistory(createDocument()),
  );
  const doc = hist.present;
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [reportId, setReportId] = useState<string | null>(null);
  const [savedFingerprint, setSavedFingerprint] = useState<string | null>(null);
  const [snapshots, setSnapshots] = useState<SnapshotMap>({});
  // Chart PNGs read from the canvas when the author switches to preview; export and print read
  // the canvas again while it is on screen, so they carry what the author sees.
  const [chartCapture, setChartCapture] = useState<ChartCapture>({ images: {}, skipped: {} });
  const canvasRef = useRef<HTMLElement | null>(null);
  const [mode, setMode] = useState<Mode>("edit");
  const [tab, setTab] = useState<SideTab>("properties");
  const [notice, setNotice] = useState<Notice>(null);
  const [pending, setPending] = useState<Pending>(null);
  const [busy, setBusy] = useState(false);
  const [reports, setReports] = useState<ReportList>({
    state: "idle",
    rows: [],
    skipped: 0,
  });

  const fingerprint = documentFingerprint(doc);
  const dirty =
    savedFingerprint === null ? doc.blocks.length > 0 : fingerprint !== savedFingerprint;
  const selected = selectedId ? (findBlock(doc, selectedId) ?? null) : null;
  const theme = themeFor(doc.theme);
  // The preview is the file as it will be written: remote images are embedded first, so the
  // frame makes no image request. Until they are ready the frame shows a plain status line.
  const [embedImages] = useState(() => createEmbedCache());
  const [previewHtml, setPreviewHtml] = useState<string | null>(null);
  useEffect(() => {
    if (mode !== "preview") {
      setPreviewHtml(null);
      return;
    }
    let cancelled = false;
    setPreviewHtml(null);
    void embedImages(remoteImageSources(doc)).then((embeddedImages) => {
      if (cancelled) return;
      setPreviewHtml(
        buildReportHtml(doc, {
          generatedAt: new Date().toISOString(),
          snapshots,
          chartImages: chartCapture.images,
          chartSkipped: chartCapture.skipped,
          embeddedImages,
          print: true,
        }),
      );
    });
    return () => {
      cancelled = true;
    };
  }, [mode, doc, snapshots, chartCapture, embedImages]);
  const bound = boundCodes(doc);
  const outline = useMemo(() => headingsOf(doc), [doc]);

  const commitDoc = useCallback((next: ReportDocument, key: string | null = null) => {
    setHist((h) => commit(h, next, key));
  }, []);

  const onSnapshot = useCallback((id: string, snap: BlockSnapshot) => {
    setSnapshots((prev) =>
      JSON.stringify(prev[id]) === JSON.stringify(snap) ? prev : { ...prev, [id]: snap },
    );
  }, []);

  const refreshReports = useCallback(async () => {
    setReports((r) => ({ ...r, state: "loading" }));
    try {
      const { reports: rows, skipped } = await listReports();
      setReports({ state: "ok", rows, skipped });
    } catch (err) {
      setReports((r) => ({
        ...r,
        state: "error",
        error: err instanceof Error ? err.message : "The report list is unavailable.",
      }));
    }
  }, []);

  useEffect(() => {
    if (tab === "reports") void refreshReports();
  }, [tab, refreshReports]);

  const addBlock = (type: BlockType) => {
    const block = makeBlock(type, idFactory);
    const index = selected
      ? doc.blocks.findIndex((b) => b.id === selected.id) + 1
      : undefined;
    commitDoc(insertBlock(doc, block, index));
    setSelectedId(block.id);
    setTab("properties");
    setNotice(null);
  };

  const editBlock = (id: string, patch: Record<string, unknown>, key: string) => {
    commitDoc(updateBlock(doc, id, patch), key);
  };

  const deleteBlock = (id: string) => {
    commitDoc(removeBlock(doc, id));
    setSelectedId((cur) => (cur === id ? null : cur));
  };

  const doReset = (next: ReportDocument) => {
    setHist(reset(next));
    setReportId(null);
    setSavedFingerprint(null);
    setSelectedId(null);
    setSnapshots({});
  };

  const applyTemplate = (template: ReportTemplate) => {
    const built = buildFromTemplate(template, doc.theme, idFactory);
    const keepTitle = doc.title !== "Untitled report" && doc.blocks.length > 0;
    const next = keepTitle ? { ...built, title: doc.title } : built;
    doReset(next);
    setSavedFingerprint(null);
    setTab("properties");
    setNotice({
      tone: "ok",
      text: `Applied the ${template.name} template. Set the symbols in the properties panel.`,
    });
  };

  const newBlank = () => {
    doReset(createDocument());
    setNotice({ tone: "ok", text: "New blank report." });
  };

  const openSaved = async (id: string) => {
    setBusy(true);
    try {
      const report = await loadReport(id);
      const parsed = parseDocument(report.document);
      if (!parsed.ok || !parsed.doc) {
        setNotice({
          tone: "error",
          text: parsed.reason ?? "The saved report could not be read.",
        });
        return;
      }
      setHist(reset(parsed.doc));
      setReportId(report.id);
      setSavedFingerprint(documentFingerprint(parsed.doc));
      setSelectedId(null);
      setSnapshots({});
      setMode("edit");
      setTab("properties");
      setNotice({
        tone: parsed.dropped > 0 ? "warn" : "ok",
        text:
          parsed.dropped > 0
            ? `Opened "${report.title}". ${parsed.dropped} block(s) were not recognised and were left out.`
            : `Opened "${report.title}".`,
      });
    } catch (err) {
      setNotice({
        tone: "error",
        text: err instanceof Error ? err.message : "The report could not be opened.",
      });
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    setBusy(true);
    try {
      const meta = await saveReport(doc, { id: reportId ?? undefined, title: doc.title });
      setReportId(meta.id);
      setSavedFingerprint(fingerprint);
      setNotice({ tone: "ok", text: `Saved "${meta.title}" to the report folder.` });
      if (tab === "reports") void refreshReports();
    } catch (err) {
      setNotice({
        tone: "error",
        text: err instanceof Error ? err.message : "The report was not saved.",
      });
    } finally {
      setBusy(false);
    }
  };

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  /** Replaces the canvas with a report read from disk. Callers check for unsaved changes first. */
  const loadFileText = (name: string, text: string, size: number) => {
    const parsed = readReportFileText(name, text, size);
    if (!parsed.ok || !parsed.doc) {
      setNotice({ tone: "error", text: parsed.reason ?? `${name} could not be opened.` });
      return;
    }
    setHist(reset(parsed.doc));
    // A file opened from disk is not in the report folder yet, so it starts unsaved.
    setReportId(null);
    setSavedFingerprint(null);
    setSelectedId(null);
    setSnapshots({});
    setMode("edit");
    setTab("properties");
    setNotice({
      tone: parsed.dropped > 0 ? "warn" : "ok",
      text:
        parsed.dropped > 0
          ? `Opened ${name}. ${parsed.dropped} block(s) were not recognised and were left out.`
          : `Opened ${name}. Save it to add it to the report folder.`,
    });
  };

  const openFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setBusy(true);
    try {
      const text = await file.text();
      // Opening a file replaces the canvas, so unsaved edits are confirmed first, like New and Open.
      if (dirty) setPending({ kind: "file", name: file.name, text, size: file.size });
      else loadFileText(file.name, text, file.size);
    } catch (err) {
      setNotice({
        tone: "error",
        text: err instanceof Error ? err.message : "The file could not be read.",
      });
    } finally {
      setBusy(false);
    }
  };

  /** Writes the report as a .fincept file through the browser, a download the author keeps. */
  const saveFile = () => {
    const name = reportFilename(doc.title, REPORT_FILE_EXTENSION);
    const ok = downloadText(name, reportFileText(doc), "application/json");
    setNotice(
      ok
        ? { tone: "ok", text: `Saved ${name}. Open it again with Open file.` }
        : {
            tone: "error",
            text: "This environment cannot save files. Save to the report folder instead.",
          },
    );
  };

  /**
   * Chart pictures for an export or print. On the canvas the charts are read now; in preview they
   * were read when the author switched to preview, and the preview shows that same set.
   */
  const currentChartCapture = (): ChartCapture =>
    mode === "edit" ? captureChartCapture(canvasRef.current ?? document) : chartCapture;

  /**
   * Notice text naming every chart left without a picture (too large even when reduced, unreadable
   * or not drawn), so an export that lacks one never looks complete by accident.
   */
  const skippedNote = (capture: ChartCapture): string => {
    const total = Object.keys(capture.skipped).length;
    if (total === 0) return "";
    const tooLarge = countTooLarge(capture.skipped);
    const head =
      total === 1 ? " One chart picture is left out" : ` ${total} chart pictures are left out`;
    const size =
      tooLarge === 0
        ? ""
        : tooLarge === total
          ? " (over the size limit even when reduced)"
          : ` (${tooLarge} over the size limit even when reduced)`;
    return `${head}${size}; each chart's data table is shown instead and says why.`;
  };

  const showPreview = () => {
    setChartCapture(captureChartCapture(canvasRef.current ?? document));
    setMode("preview");
  };

  /**
   * The file-ready HTML: remote https images are fetched once and embedded as data URLs, so
   * the file opens with no network request. Images that cannot be embedded are left out and
   * counted in the returned note.
   */
  const buildFileHtml = async (
    options: Omit<Parameters<typeof buildReportHtml>[1], "embeddedImages">,
  ) => {
    const sources = remoteImageSources(doc);
    const embeddedImages = await embedRemoteImages(sources);
    const tried = sources.slice(0, MAX_REMOTE_IMAGES);
    const failed = tried.filter((s) => !embeddedImages[s]).length;
    const overLimit = sources.length - tried.length;
    const leftOut = failed + overLimit;
    const parts: string[] = [];
    if (failed > 0) {
      parts.push(
        `${failed} of ${sources.length} remote image${sources.length === 1 ? " is" : "s are"} left out: ${failed === 1 ? "it" : "they"} could not be fetched as an image at export time.`,
      );
    }
    if (overLimit > 0) {
      parts.push(
        `${overLimit} remote image${overLimit === 1 ? " is" : "s are"} left out: a file embeds at most ${MAX_REMOTE_IMAGES}.`,
      );
    }
    const note =
      sources.length === 0
        ? ""
        : leftOut === 0
          ? ` ${sources.length === 1 ? "The remote image is" : `${sources.length} remote images are`} embedded.`
          : ` ${parts.join(" ")}`;
    return { html: buildReportHtml(doc, { ...options, embeddedImages }), note, leftOut };
  };

  const exportHtml = async () => {
    const capture = currentChartCapture();
    const { html, note: imageNote, leftOut } = await buildFileHtml({
      generatedAt: new Date().toISOString(),
      snapshots,
      chartImages: capture.images,
      chartSkipped: capture.skipped,
      theme,
    });
    const ok = downloadText(reportFilename(doc.title, "html"), html);
    setNotice(
      ok
        ? {
            tone: skippedNote(capture) || leftOut > 0 ? "warn" : "ok",
            text: `HTML exported. It opens offline and carries each block's source and as-of time.${skippedNote(capture)}${imageNote}`,
          }
        : {
            tone: "error",
            text: "This environment cannot save files. Copy the report from the preview instead.",
          },
    );
  };

  const print = async () => {
    const capture = currentChartCapture();
    const { html, note: imageNote } = await buildFileHtml({
      generatedAt: new Date().toISOString(),
      snapshots,
      chartImages: capture.images,
      chartSkipped: capture.skipped,
      print: true,
    });
    // The print runs after the hidden frame loads, so a refusal arrives later and replaces this notice.
    const ok = printHtml(html, () =>
      setNotice({
        tone: "error",
        text: "The host refused the print. Export HTML and print that file from a browser instead.",
      }),
    );
    setNotice(
      ok
        ? {
            tone: skippedNote(capture) ? "warn" : "ok",
            text: `Sent to the print dialog. Choose Save as PDF to write a PDF with page numbers.${skippedNote(capture)}${imageNote}`,
          }
        : { tone: "error", text: "Printing is not available in this environment." },
    );
  };

  const confirmPending = () => {
    const action = pending;
    setPending(null);
    if (!action) return;
    if (action.kind === "new") newBlank();
    else if (action.kind === "open") void openSaved(action.id);
    else if (action.kind === "file") loadFileText(action.name, action.text, action.size);
    else if (action.kind === "template") applyTemplate(action.template);
    else if (action.kind === "delete") void removeSaved(action.meta);
  };

  const requestNew = () => {
    if (dirty) setPending({ kind: "new" });
    else newBlank();
  };
  const requestOpen = (id: string) => {
    if (dirty) setPending({ kind: "open", id });
    else void openSaved(id);
  };
  const requestTemplate = (template: ReportTemplate) => {
    if (doc.blocks.length > 0 && dirty) setPending({ kind: "template", template });
    else applyTemplate(template);
  };

  const removeSaved = async (meta: SavedReportMeta) => {
    try {
      await deleteReport(meta.id);
      if (reportId === meta.id) setReportId(null);
      setNotice({ tone: "ok", text: `Deleted "${meta.title}" from the report folder.` });
      void refreshReports();
    } catch (err) {
      setNotice({
        tone: "error",
        text: err instanceof Error ? err.message : "The report was not deleted.",
      });
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    const mod = e.ctrlKey || e.metaKey;
    if (!mod) return;
    const typing = TYPED_TARGETS.test((e.target as HTMLElement).tagName);
    const key = e.key.toLowerCase();
    if (key === "z" && !typing) {
      e.preventDefault();
      setHist((h) => (e.shiftKey ? redo(h) : undo(h)));
    } else if (key === "y" && !typing) {
      e.preventDefault();
      setHist((h) => redo(h));
    } else if (key === "s") {
      e.preventDefault();
      if (!busy) void save();
    } else if (key === "p") {
      e.preventDefault();
      print();
    }
  };

  const statusText =
    doc.blocks.length === 0
      ? "Empty report"
      : `${doc.blocks.length} block${doc.blocks.length === 1 ? "" : "s"} · ${bound.length} data source${bound.length === 1 ? "" : "s"}`;
  const dirtyPill = dirty ? (
    <Pill tone="warn">Unsaved changes</Pill>
  ) : reportId ? (
    <Pill tone="positive">Saved</Pill>
  ) : (
    <Pill tone="neutral">Not saved yet</Pill>
  );

  return (
    <Pane>
      <PaneHeader
        code={code}
        title="Report Builder"
        subtitle={`${doc.title} · ${statusText} · print uses the paper theme`}
        trailing={dirtyPill}
      />
      <PaneBody>
        <article
          className="rpt-root"
          onKeyDown={onKeyDown}
          style={themeVariables(theme) as CSSProperties}
        >
          <div className="rpt-toolbar" role="toolbar" aria-label="Report actions">
            <button type="button" className="btn" onClick={requestNew}>
              New
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => setTab("reports")}
              aria-pressed={tab === "reports"}
            >
              Open
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => void save()}
              disabled={busy}
            >
              Save
            </button>
            <button type="button" className="btn" onClick={() => fileInputRef.current?.click()}>
              Open file
            </button>
            <input
              ref={fileInputRef}
              type="file"
              aria-label="Open report file"
              accept=".fincept,.json,application/json"
              hidden
              onChange={(e) => void openFile(e)}
            />
            <button type="button" className="btn" onClick={saveFile}>
              Save file
            </button>
            <span className="rpt-sep" aria-hidden="true" />
            <button
              type="button"
              className="btn"
              onClick={() => setHist((h) => undo(h))}
              disabled={!canUndo(hist)}
              aria-label="Undo"
            >
              Undo
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => setHist((h) => redo(h))}
              disabled={!canRedo(hist)}
              aria-label="Redo"
            >
              Redo
            </button>
            <span className="rpt-sep" aria-hidden="true" />
            <div className="rpt-mode" role="group" aria-label="Canvas view">
              <button
                type="button"
                className="btn"
                aria-pressed={mode === "edit"}
                onClick={() => setMode("edit")}
              >
                Edit
              </button>
              <button
                type="button"
                className="btn"
                aria-pressed={mode === "preview"}
                onClick={showPreview}
              >
                Preview
              </button>
            </div>
            <span className="rpt-sep" aria-hidden="true" />
            {bound.length > 0 ? (
              <>
                <span
                  className="rpt-muted rpt-inline"
                  title="Each data block re-runs its own call on the live schedule and shows its as-of time."
                >
                  Blocks refresh automatically
                </span>
                <span className="rpt-sep" aria-hidden="true" />
              </>
            ) : null}
            <label className="rpt-inline">
              <span>Theme</span>
              <select
                className="rpt-input"
                value={doc.theme}
                onChange={(e) => commitDoc(setTheme(doc, e.target.value as ThemeId))}
              >
                {THEME_IDS.map((id) => (
                  <option key={id} value={id}>
                    {THEMES[id].label}
                  </option>
                ))}
              </select>
            </label>
            <span className="rpt-spacer" />
            <button type="button" className="btn" onClick={() => void exportHtml()}>
              Export HTML
            </button>
            <button type="button" className="btn" onClick={() => void print()}>
              Print or PDF
            </button>
          </div>

          {notice ? (
            <p className={`rpt-notice rpt-notice--${notice.tone}`} role="status">
              {notice.text}
            </p>
          ) : null}

          <div className="rpt-workspace">
            <nav className="rpt-palette" aria-label="Add component">
              {(["Text", "Data", "Live market", "Layout"] as const).map((group) => (
                <div key={group} className="rpt-palette__group">
                  <div className="rpt-palette__title">{group}</div>
                  {BLOCK_CATALOG.filter((b) => b.group === group).map((b) => (
                    <button
                      key={b.type}
                      type="button"
                      className="rpt-palette__item"
                      title={b.hint}
                      aria-label={`Add ${b.label}`}
                      onClick={() => addBlock(b.type)}
                      disabled={mode === "preview"}
                    >
                      {b.label}
                    </button>
                  ))}
                </div>
              ))}
            </nav>

            <section
              className="rpt-canvas"
              aria-label="Report canvas"
              ref={(el) => {
                canvasRef.current = el;
              }}
            >
              {mode === "preview" ? (
                previewHtml === null ? (
                  <p className="rpt-preview-status" role="status">
                    Preparing the preview. Remote images are fetched first so the preview matches
                    the file.
                  </p>
                ) : (
                  <iframe
                    className="rpt-preview"
                    title="Print preview"
                    srcDoc={previewHtml}
                    // Empty sandbox: the preview runs no script and cannot reach the app origin.
                    sandbox=""
                  />
                )
              ) : (
                <div className="rpt-page" aria-label="Report page">
                  <input
                    className="rpt-title"
                    aria-label="Report title"
                    value={doc.title}
                    onChange={(e) => commitDoc(setTitle(doc, e.target.value), "title")}
                  />
                  {doc.blocks.length === 0 ? (
                    <Empty
                      title="Empty report"
                      body="Add a component from the palette, or start from a template in the Templates tab."
                    />
                  ) : (
                    <ol className="rpt-blocks" aria-label="Blocks">
                      {doc.blocks.map((block, index) => (
                        <BlockFrame
                          key={block.id}
                          block={block}
                          index={index}
                          count={doc.blocks.length}
                          selected={selectedId === block.id}
                          onSelect={() => setSelectedId(block.id)}
                          onMove={(delta) => commitDoc(moveBlock(doc, block.id, delta))}
                          onDuplicate={() => {
                            const next = duplicateBlock(doc, block.id, idFactory);
                            commitDoc(next);
                          }}
                          onDelete={() => deleteBlock(block.id)}
                          onSnapshot={onSnapshot}
                          outline={outline}
                        />
                      ))}
                    </ol>
                  )}
                </div>
              )}
            </section>

            <aside className="rpt-side" aria-label="Report side panel">
              <Tabs
                variant="segmented"
                ariaLabel="Side panel sections"
                active={tab}
                onChange={(id) => setTab(id as SideTab)}
                items={[
                  { id: "properties", label: "Properties" },
                  { id: "templates", label: "Templates" },
                  { id: "reports", label: "Reports" },
                ]}
              />
              {tab === "properties" ? (
                selected ? (
                  <div className="rpt-props">
                    <div className="rpt-props__head">
                      <strong>{blockLabel(selected.type)}</strong>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => deleteBlock(selected.id)}
                      >
                        Delete block
                      </button>
                    </div>
                    <PropsEditor
                      block={selected}
                      onChange={(patch, key) => editBlock(selected.id, patch, key)}
                    />
                  </div>
                ) : (
                  <p className="rpt-muted rpt-pad">
                    Select a block on the canvas to edit it. Report theme and title are in
                    the toolbar and above the page.
                  </p>
                )
              ) : null}
              {tab === "templates" ? (
                <div className="rpt-templates">
                  <button type="button" className="btn" onClick={requestNew}>
                    Blank report
                  </button>
                  {TEMPLATES.map((t) => (
                    <div key={t.id} className="rpt-template">
                      <div className="rpt-template__name">{t.name}</div>
                      <p className="rpt-muted">{t.description}</p>
                      <p className="rpt-codes">
                        {templateCodes(t).length ? (
                          <>Reads: {templateCodes(t).join(", ")}</>
                        ) : (
                          <>No data bindings</>
                        )}
                      </p>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => requestTemplate(t)}
                        aria-label={`Apply ${t.name} template`}
                      >
                        Apply {t.name}
                      </button>
                    </div>
                  ))}
                </div>
              ) : null}
              {tab === "reports" ? (
                <ReportsTab
                  list={reports}
                  currentId={reportId}
                  onOpen={requestOpen}
                  onDelete={(meta) => setPending({ kind: "delete", meta })}
                />
              ) : null}
            </aside>
          </div>
        </article>

        <ConfirmDialog
          open={pending !== null}
          title={
            pending?.kind === "delete"
              ? "Delete this saved report?"
              : "Discard unsaved changes?"
          }
          body={
            pending?.kind === "delete"
              ? `"${pending.meta.title}" is removed from the report folder. This cannot be undone.`
              : "The report has changes that are not saved. Continuing replaces the canvas with the new content."
          }
          confirmLabel={pending?.kind === "delete" ? "Delete" : "Continue"}
          cancelLabel="Keep editing"
          destructive={pending?.kind === "delete"}
          onConfirm={confirmPending}
          onCancel={() => setPending(null)}
        />
      </PaneBody>
      <PaneFooter>
        <StatusSection label="blocks" value={doc.blocks.length} />
        <StatusSection label="sources" value={bound.length} />
        <StatusSection label="theme" value={theme.label} tone="accent" />
      </PaneFooter>
    </Pane>
  );
}

function BlockFrame({
  block,
  index,
  count,
  selected,
  onSelect,
  onMove,
  onDuplicate,
  onDelete,
  onSnapshot,
  outline,
}: {
  block: Block;
  index: number;
  count: number;
  selected: boolean;
  onSelect: () => void;
  onMove: (delta: -1 | 1) => void;
  onDuplicate: () => void;
  onDelete: () => void;
  onSnapshot: (id: string, snap: BlockSnapshot) => void;
  outline: OutlineEntry[];
}) {
  const label = blockLabel(block.type);
  return (
    <li className={`rpt-block${selected ? " is-selected" : ""}`} onClick={onSelect}>
      <div className="rpt-block__bar">
        <span className="rpt-block__type">{label}</span>
        <span className="rpt-block__actions">
          <button
            type="button"
            className="btn"
            aria-label={`Move ${label} up`}
            onClick={(e) => {
              e.stopPropagation();
              onMove(-1);
            }}
            disabled={index === 0}
          >
            Up
          </button>
          <button
            type="button"
            className="btn"
            aria-label={`Move ${label} down`}
            onClick={(e) => {
              e.stopPropagation();
              onMove(1);
            }}
            disabled={index === count - 1}
          >
            Down
          </button>
          <button
            type="button"
            className="btn"
            aria-label={`Duplicate ${label}`}
            onClick={(e) => {
              e.stopPropagation();
              onDuplicate();
            }}
          >
            Duplicate
          </button>
          <button
            type="button"
            className="btn"
            aria-label={`Delete ${label}`}
            onClick={(e) => {
              e.stopPropagation();
              onDelete();
            }}
          >
            Delete
          </button>
        </span>
      </div>
      <div className="rpt-block__body">
        <BlockView
          block={block}
          onSnapshot={onSnapshot}
          outline={outline}
        />
      </div>
    </li>
  );
}

function ReportsTab({
  list,
  currentId,
  onOpen,
  onDelete,
}: {
  list: ReportList;
  currentId: string | null;
  onOpen: (id: string) => void;
  onDelete: (meta: SavedReportMeta) => void;
}) {
  if (list.state === "loading" && list.rows.length === 0) {
    return <p className="rpt-muted rpt-pad">Loading saved reports…</p>;
  }
  if (list.state === "error") {
    return (
      <p className="rpt-notice rpt-notice--error rpt-pad" role="status">
        Saved reports are unavailable: {list.error}
      </p>
    );
  }
  if (list.rows.length === 0) {
    return (
      <p className="rpt-muted rpt-pad">
        No saved reports yet. Save a report to see it here, newest first.
      </p>
    );
  }
  return (
    <div className="rpt-reports">
      <p className="rpt-muted">
        Recent reports, newest first. Stored in the app data folder.
      </p>
      {list.skipped > 0 ? (
        <p className="rpt-notice rpt-notice--warn">
          {list.skipped} unreadable file(s) were skipped.
        </p>
      ) : null}
      <ul className="rpt-report-list">
        {list.rows.map((row) => (
          <li key={row.id} className={row.id === currentId ? "is-current" : undefined}>
            <button
              type="button"
              className="rpt-report-list__open"
              onClick={() => onOpen(row.id)}
            >
              <span className="rpt-report-list__title">{row.title}</span>
              <span className="rpt-muted">
                {row.blocks} blocks · saved{" "}
                {row.saved_at
                  ? row.saved_at.replace("T", " ").slice(0, 16)
                  : "time not recorded"}
              </span>
            </button>
            <button
              type="button"
              className="btn"
              aria-label={`Delete ${row.title}`}
              onClick={() => onDelete(row)}
            >
              Delete
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

export default RPTPane;
