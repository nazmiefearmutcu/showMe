/**
 * SHEET — Spreadsheet pane.
 *
 * A local workbook with formulas (engine in ui/src/sheet), several sheets, find, undo and
 * redo, CSV and XLSX import and export, and an autosave to the app data directory. No login
 * and no provider. Other panes send their tables here through sheet/bridge.ts.
 *
 * Editing happens in the formula bar: typing on a selected cell, F2 or double-click all
 * start an edit there. Enter commits, Tab commits and moves right, Escape cancels.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type KeyboardEvent,
} from "react";
import { Pane, PaneBody, PaneFooter, PaneHeader, Tabs } from "@/design-system";
import {
  boxContains,
  boxToA1,
  formatNumber,
  isError,
  parseCsv,
  SheetHistory,
  toA1,
  Workbook,
  selectionStats,
  type Box,
  type Clip,
  type FindHit,
  type Scalar,
} from "@/sheet";
import {
  DEFAULT_COL_WIDTH,
  UI_MAX_COLS,
  boxCells,
  clampPos,
  gridExtent,
  moveSelection,
  scanLimit,
  selectionBox,
  singleCell,
  type NavKey,
  type Pos,
  type Selection,
} from "@/sheet/grid-model";
import {
  docToWorkbook,
  loadWorkspaceRemote,
  saveWorkspaceRemote,
  widthsOf,
  workbookToDoc,
  type ColumnWidths,
} from "@/sheet/workspace";
import {
  downloadXlsx,
  exportSheetCsv,
  exportXlsx,
  importFile,
  type ImportedFile,
} from "@/sheet/io";
import { storeXlsxInFiles } from "@/sheet/io-files";
import { planSheetRefresh, sentTableCode } from "@/sheet/refresh";
import { subscribeModelOutputs } from "@/sheet/model-outputs";
import { publishSheetSource } from "@/sheet/cell-links";
import { SHEET_IMPORT_EVENT, subscribeSheetSources, takeQueuedSheetImports } from "@/sheet/bridge";
import { draftOf, toEngineRows, uniqueSheetName } from "@/sheet/rows";
import { SheetGrid } from "@/sheet/ui/SheetGrid";
import { type SheetMenuItem, SheetContextMenu } from "@/sheet/ui/SheetContextMenu";
import type { FunctionPaneProps } from "./registry-types";
import "@/sheet/ui/SheetPane.css";

const AUTOSAVE_DELAY_MS = 800;
const MAX_ROW_POS = 1_048_575;
const NAV_KEYS = new Set<string>([
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);
const LAST_SHEET_MESSAGE = "Cannot delete the last sheet. Add another sheet first.";

type LoadState =
  | { readonly kind: "loading" }
  | { readonly kind: "ready" }
  | { readonly kind: "blocked"; readonly message: string };

type SaveState =
  | { readonly kind: "idle" }
  | { readonly kind: "pending" }
  | { readonly kind: "saving" }
  | { readonly kind: "saved"; readonly at: string }
  | { readonly kind: "error"; readonly message: string };

interface Session {
  readonly wb: Workbook;
  readonly history: SheetHistory;
}

interface Draft {
  readonly row: number;
  readonly col: number;
  readonly text: string;
}

interface ClipboardState {
  readonly clip: Clip;
  readonly tsv: string;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : "The action failed.";
}

function timeText(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function saveLabel(s: SaveState): string {
  switch (s.kind) {
    case "idle":
      return "Saved on this machine";
    case "pending":
      return "Unsaved changes";
    case "saving":
      return "Saving…";
    case "saved":
      return `Saved ${timeText(s.at)}`;
    case "error":
      return `Not saved: ${s.message}`;
  }
}

export function SHEETPane({ code }: FunctionPaneProps) {
  const sessionRef = useRef<Session | null>(null);
  const [load, setLoad] = useState<LoadState>({ kind: "loading" });
  const [reloadKey, setReloadKey] = useState(0);
  const [version, setVersion] = useState(0);
  const [active, setActive] = useState("Sheet1");
  const [selection, setSelection] = useState<Selection>(singleCell(0, 0));
  const [reveal, setReveal] = useState<{ pos: Pos; nonce: number } | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const draftRef = useRef<Draft | null>(null);
  const [frozenTopRow, setFrozenTopRow] = useState(false);
  const [widths, setWidths] = useState<ColumnWidths>({});
  const [message, setMessage] = useState<string | null>(null);
  const [notices, setNotices] = useState<string[]>([]);
  const [save, setSave] = useState<SaveState>({ kind: "idle" });
  const [busy, setBusy] = useState<"import" | "export" | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [findText, setFindText] = useState("");
  const [matchCase, setMatchCase] = useState(false);
  const [wholeCell, setWholeCell] = useState(false);
  const [hitIndex, setHitIndex] = useState(-1);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const dirtyRef = useRef(false);
  const clipboardRef = useRef<ClipboardState | null>(null);
  const pasteValuesRef = useRef(false);
  const formulaRef = useRef<HTMLInputElement | null>(null);
  const renameRef = useRef<HTMLInputElement | null>(null);

  const touch = useCallback(() => {
    dirtyRef.current = true;
    setVersion((v) => v + 1);
  }, []);

  const setDraftBoth = useCallback((next: Draft | null) => {
    draftRef.current = next;
    setDraft(next);
  }, []);

  // ---- load --------------------------------------------------------------------------------
  useEffect(() => {
    let cancelled = false;
    setLoad({ kind: "loading" });
    loadWorkspaceRemote()
      .then(({ doc }) => {
        if (cancelled) return;
        const wb = doc ? docToWorkbook(doc) : new Workbook();
        sessionRef.current = { wb, history: new SheetHistory(wb) };
        setActive(
          doc?.active && wb.hasSheet(doc.active)
            ? doc.active
            : (wb.sheetNames[0] ?? "Sheet1"),
        );
        setFrozenTopRow(doc?.frozen_top_row === true);
        setWidths(doc ? widthsOf(doc) : {});
        setSelection(singleCell(0, 0));
        setSave(doc?.saved_at ? { kind: "saved", at: doc.saved_at } : { kind: "idle" });
        setVersion((v) => v + 1);
        setLoad({ kind: "ready" });
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        // A workspace that failed to load is never autosaved over: the file stays as it is.
        setLoad({ kind: "blocked", message: errorText(err) });
      });
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  // ---- autosave ----------------------------------------------------------------------------
  useEffect(() => {
    if (load.kind !== "ready" || !dirtyRef.current) return undefined;
    setSave({ kind: "pending" });
    const handle = window.setTimeout(() => {
      const current = sessionRef.current;
      if (!current) return;
      dirtyRef.current = false;
      setSave({ kind: "saving" });
      const doc = workbookToDoc(current.wb, { active, frozenTopRow, widths });
      saveWorkspaceRemote(doc)
        // An edit made while this save was in flight keeps the "unsaved" label until its own save lands.
        .then(({ saved_at }) => {
          if (!dirtyRef.current) setSave({ kind: "saved", at: saved_at });
        })
        .catch((err: unknown) => {
          dirtyRef.current = true;
          setSave({ kind: "error", message: errorText(err) });
        });
    }, AUTOSAVE_DELAY_MS);
    return () => window.clearTimeout(handle);
  }, [load.kind, version, active, frozenTopRow, widths]);

  // Closing the pane within the autosave delay must not lose the last edits: flush them on unmount.
  const extrasRef = useRef({ active, frozenTopRow, widths });
  useEffect(() => {
    extrasRef.current = { active, frozenTopRow, widths };
  }, [active, frozenTopRow, widths]);
  useEffect(
    () => () => {
      const current = sessionRef.current;
      if (!current || !dirtyRef.current) return;
      dirtyRef.current = false;
      saveWorkspaceRemote(workbookToDoc(current.wb, extrasRef.current)).catch(() => undefined);
    },
    [],
  );

  const wb = sessionRef.current?.wb ?? null;
  const history = sessionRef.current?.history ?? null;
  const sheetNames: string[] = wb ? [...wb.sheetNames] : [];
  const activeName =
    wb && sheetNames.includes(active) ? active : (sheetNames[0] ?? "Sheet1");

  // ---- mutations ---------------------------------------------------------------------------
  const runMutation = useCallback(
    (label: string, mutate: (w: Workbook) => void): boolean => {
      const s = sessionRef.current;
      if (!s) return false;
      try {
        s.history.run(label, mutate);
        setMessage(null);
        touch();
        return true;
      } catch (err) {
        setMessage(errorText(err));
        return false;
      }
    },
    [touch],
  );

  const gotoPos = useCallback((pos: Pos) => {
    setSelection(singleCell(pos.row, pos.col));
    setReveal((prev) => ({ pos, nonce: (prev?.nonce ?? 0) + 1 }));
  }, []);

  const startEdit = useCallback(
    (pos: Pos, seed?: string) => {
      const s = sessionRef.current;
      if (!s) return;
      const p = clampPos(pos, MAX_ROW_POS + 1, UI_MAX_COLS);
      const raw = s.wb.getCell(activeName, p.row, p.col)?.raw;
      setDraftBoth({ row: p.row, col: p.col, text: seed ?? draftOf(raw) });
      setSelection(singleCell(p.row, p.col));
      formulaRef.current?.focus();
    },
    [activeName, setDraftBoth],
  );

  const commitDraft = (move: "down" | "up" | "right" | "stay") => {
    const d = draftRef.current;
    if (!d) return;
    const ok = runMutation(`Edit ${toA1(d.row, d.col)}`, (w) =>
      w.setCell(activeName, d.row, d.col, d.text),
    );
    if (!ok) return; // keep the draft so the formula can be fixed
    setDraftBoth(null);
    // A blur-commit ("stay", the user clicked elsewhere) must not move the selection back.
    if (move === "stay") return;
    const next =
      move === "down"
        ? { row: d.row + 1, col: d.col }
        : move === "up"
          ? { row: d.row - 1, col: d.col }
          : move === "right"
            ? { row: d.row, col: d.col + 1 }
            : { row: d.row, col: d.col };
    gotoPos(clampPos(next, MAX_ROW_POS + 1, UI_MAX_COLS));
    // Keep keyboard focus in the grid after Enter or Tab.
    document.querySelector<HTMLElement>(".sheet-grid")?.focus();
  };

  const cancelDraft = () => {
    setDraftBoth(null);
    setMessage(null);
    document.querySelector<HTMLElement>(".sheet-grid")?.focus();
  };

  const used = wb ? wb.usedBox(activeName) : null;
  const extent = gridExtent(used, selection.focus);
  const colWidths = useMemo(
    () =>
      Array.from(
        { length: UI_MAX_COLS },
        (_, c) => widths[activeName]?.[String(c)] ?? DEFAULT_COL_WIDTH,
      ),
    [widths, activeName],
  );

  const box: Box = selectionBox(selection);
  const selectedCount = boxCells(box);
  const statsAllowed = scanLimit(box).ok;

  const stats = useMemo(() => {
    if (!wb || !statsAllowed) return null;
    const values: Scalar[] = [];
    for (let r = box.r1; r <= box.r2; r++) {
      for (let c = box.c1; c <= box.c2; c++) values.push(wb.getValue(activeName, r, c));
    }
    return selectionStats(values);
    // version: the workbook is mutable, so re-derive after each recorded change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wb, activeName, box.r1, box.c1, box.r2, box.c2, statsAllowed, version]);

  // ---- find --------------------------------------------------------------------------------
  const hits = useMemo<FindHit[]>(() => {
    if (!wb || findText === "") return [];
    return wb.find(findText, { sheet: activeName, matchCase, wholeCell });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wb, activeName, findText, matchCase, wholeCell, version]);

  const gotoHit = (step: 1 | -1) => {
    if (hits.length === 0) return;
    const next = (hitIndex + step + hits.length) % hits.length;
    setHitIndex(next);
    gotoPos({ row: hits[next].row, col: hits[next].col });
  };

  // ---- sheet tabs -----------------------------------------------------------------------------
  const selectSheet = (name: string) => {
    setActive(name);
    setSelection(singleCell(0, 0));
    setHitIndex(-1);
    setConfirmDelete(false);
    setRenaming(null);
    touch();
  };

  const addSheet = () => {
    let created = "";
    if (
      runMutation("Add sheet", (w) => {
        created = w.addSheet();
      })
    )
      selectSheet(created);
  };

  const beginRename = () => {
    setConfirmDelete(false);
    setRenaming(activeName);
    window.setTimeout(() => renameRef.current?.select(), 0);
  };

  const finishRename = (value: string) => {
    const from = renaming;
    setRenaming(null);
    if (from === null) return;
    const to = value.trim();
    if (to === "" || to === from) return;
    if (!runMutation("Rename sheet", (w) => w.renameSheet(from, to))) {
      setRenaming(from);
      return;
    }
    setWidths((prev) => {
      const next = { ...prev };
      if (next[from]) {
        next[to] = next[from];
        delete next[from];
      }
      return next;
    });
    setActive(to);
  };

  const deleteSheet = () => {
    if (!wb) return;
    if (sheetNames.length <= 1) {
      setMessage(LAST_SHEET_MESSAGE);
      setConfirmDelete(false);
      return;
    }
    const target = activeName;
    if (!runMutation("Delete sheet", (w) => w.deleteSheet(target))) return;
    setWidths((prev) => {
      const next = { ...prev };
      delete next[target];
      return next;
    });
    selectSheet(sessionRef.current?.wb.sheetNames[0] ?? "Sheet1");
  };

  // ---- import / export / bridge ------------------------------------------------------------------
  const importFileCells = (imported: ImportedFile, label: string) => {
    let first = "";
    const ok = runMutation(label, (w) => {
      for (const s of imported.sheets) {
        const name = uniqueSheetName(s.name, w.sheetNames);
        w.addSheet(name);
        w.importRows(name, 0, 0, toEngineRows(s.rows, imported.typed));
        if (!first) first = name;
      }
    });
    if (!ok) return;
    setNotices([
      ...imported.notices,
      ...imported.sheets.flatMap((s) => s.notices.map((n) => `${s.name}: ${n}`)),
    ]);
    if (first) selectSheet(first);
  };

  const onPickFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !wb) return;
    setBusy("import");
    setMessage(null);
    try {
      importFileCells(await importFile(file), `Import ${file.name}`);
    } catch (err) {
      setMessage(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  const onExportCsv = () => {
    if (!wb) return;
    if (!exportSheetCsv(wb, activeName))
      setMessage("CSV download is not available in this window.");
  };

  const onExportXlsx = async () => {
    if (!wb) return;
    setBusy("export");
    setMessage(null);
    try {
      const bytes = await exportXlsx(wb);
      const name = `workbook-${new Date().toISOString().slice(0, 10)}.xlsx`;
      // The export is kept in FILES (source SHEET); the browser download is a second copy.
      let storedName: string | null = null;
      let storeProblem: string | null = null;
      try {
        storedName = await storeXlsxInFiles(bytes, name);
      } catch (err) {
        storeProblem = errorText(err);
      }
      const downloaded = downloadXlsx(bytes, name);
      if (storedName !== null) setNotices([`Saved ${storedName} to FILES (source SHEET).`]);
      if (storeProblem !== null) setMessage(`Not saved to FILES: ${storeProblem}`);
      if (!downloaded && storedName === null) {
        setMessage("XLSX export is not available in this window.");
      }
    } catch (err) {
      setMessage(errorText(err));
    } finally {
      setBusy(null);
    }
  };

  // A table sent from a pane follows that pane: when the pane shows a newer table, the sheet is
  // written over the same cells as one undoable change. No refresh control; it updates by itself.
  const followSentTable = useCallback(
    (sourceCode: string | null) => {
      if (!wb) return;
      const code = sentTableCode(wb, activeName);
      if (code === null || (sourceCode !== null && sourceCode !== code)) return;
      const plan = planSheetRefresh(wb, activeName);
      if (plan.kind !== "refresh") return;
      const sheet = activeName;
      if (runMutation(`Update ${plan.sourceCode} table`, (w) => w.importRows(sheet, 0, 0, plan.rows))) {
        setNotices([plan.message]);
      }
    },
    [wb, activeName, runMutation],
  );
  const followRef = useRef(followSentTable);
  followRef.current = followSentTable;
  useEffect(() => subscribeSheetSources((code) => followRef.current(code)), []);
  // Opening a sent sheet catches up with a newer table the pane showed meanwhile.
  useEffect(() => {
    followRef.current(null);
  }, [activeName, wb]);

  // Tables sent from other panes ("Send to SHEET"): queued until the workbook is ready.
  useEffect(() => {
    const drain = () => {
      if (!sessionRef.current) return;
      const requests = takeQueuedSheetImports();
      if (requests.length === 0) return;
      let last = "";
      for (const req of requests) {
        let created = "";
        const ok = runMutation(`Send ${req.sourceCode} to sheet`, (w) => {
          created = uniqueSheetName(req.name, w.sheetNames);
          w.addSheet(created);
          // Sent tables are typed values: text stays text, so "=..." or "12" from a pane is not parsed.
          w.importRows(created, 0, 0, toEngineRows(req.rows, true));
        });
        if (ok) last = created;
      }
      if (last) {
        const newest = requests[requests.length - 1];
        setNotices([`Received ${newest.sourceCode} as of ${timeText(newest.asOf)}.`]);
        selectSheet(last);
      }
    };
    if (load.kind === "ready") drain();
    window.addEventListener(SHEET_IMPORT_EVENT, drain);
    return () => window.removeEventListener(SHEET_IMPORT_EVENT, drain);
    // runMutation is stable; selectSheet only calls state setters and touch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load.kind, runMutation]);

  // Model panes (DCF, WACC) publish headline outputs: MODEL() cells update when they do. A refresh
  // is not an edit, so it does not mark the workbook unsaved.
  useEffect(() => {
    return subscribeModelOutputs(() => {
      const s = sessionRef.current;
      if (!s) return;
      s.wb.refreshModelOutputs();
      setVersion((v) => v + 1);
    });
  }, []);

  // Cell links: model panes (DCF, WACC) read sheet cells through the open workbook. Publish it
  // after every recalculation, and withdraw it when SHEET closes, so a linked input never reads a
  // workbook that is no longer on screen.
  useEffect(() => {
    const s = sessionRef.current;
    publishSheetSource(s ? s.wb : null, new Date().toISOString());
  }, [version]);
  useEffect(() => () => publishSheetSource(null, null), []);

  // ---- clipboard ----------------------------------------------------------------------------------
  const onCopy = (e: ClipboardEvent<HTMLDivElement>) => {
    if (!wb || draft) return;
    const tsv = wb
      .rowsOf(activeName, box)
      .map((r) => r.join("\t"))
      .join("\n");
    clipboardRef.current = { clip: wb.copy(activeName, box), tsv };
    e.clipboardData.setData("text/plain", tsv);
    e.preventDefault();
  };

  const onCut = (e: ClipboardEvent<HTMLDivElement>) => {
    if (!wb || draft) return;
    onCopy(e);
    const target = box;
    runMutation("Cut", (w) => w.clearBox(activeName, target));
  };

  const onPaste = (e: ClipboardEvent<HTMLDivElement>) => {
    if (!wb || draft) return;
    e.preventDefault();
    const valuesOnly = pasteValuesRef.current;
    pasteValuesRef.current = false;
    const text = e.clipboardData.getData("text/plain");
    const own = clipboardRef.current;
    if (own && text === own.tsv) {
      // Paste from this sheet: formulas keep their text and relative references shift.
      runMutation(valuesOnly ? "Paste values" : "Paste", (w) =>
        w.paste(activeName, box.r1, box.c1, own.clip, valuesOnly ? "values" : "all"),
      );
      return;
    }
    const trimmed = text.replace(/\r?\n$/, "");
    if (trimmed === "") return;
    const rows = parseCsv(trimmed, "\t");
    runMutation("Paste", (w) => w.importRows(activeName, box.r1, box.c1, rows));
  };

  // ---- structure ------------------------------------------------------------------------------------
  const insertRows = () => {
    const n = box.r2 - box.r1 + 1;
    runMutation(n > 1 ? `Insert ${n} rows` : "Insert row", (w) =>
      w.insertRows(activeName, box.r1, n),
    );
  };
  const deleteRows = () => {
    const n = box.r2 - box.r1 + 1;
    runMutation(n > 1 ? `Delete ${n} rows` : "Delete row", (w) =>
      w.deleteRows(activeName, box.r1, n),
    );
  };
  const insertCols = () => {
    const n = box.c2 - box.c1 + 1;
    runMutation(n > 1 ? `Insert ${n} columns` : "Insert column", (w) =>
      w.insertCols(activeName, box.c1, n),
    );
  };
  const deleteCols = () => {
    const n = box.c2 - box.c1 + 1;
    runMutation(n > 1 ? `Delete ${n} columns` : "Delete column", (w) =>
      w.deleteCols(activeName, box.c1, n),
    );
  };

  const undo = () => {
    if (history?.undo()) {
      setDraftBoth(null);
      setMessage(null);
      touch();
    }
  };
  const redo = () => {
    if (history?.redo()) {
      setDraftBoth(null);
      setMessage(null);
      touch();
    }
  };

  // ---- keyboard ---------------------------------------------------------------------------------------
  const onGridKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!wb) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.altKey) {
      const key = e.key.toLowerCase();
      if (key === "z" && !e.shiftKey) {
        e.preventDefault();
        undo();
        return;
      }
      if (key === "y" || (key === "z" && e.shiftKey)) {
        e.preventDefault();
        redo();
        return;
      }
      if (key === "f") {
        e.preventDefault();
        document.getElementById(`sheet-find-${activeName}`)?.focus();
        return;
      }
      if (key === "a") {
        e.preventDefault();
        if (used)
          setSelection({
            anchor: { row: used.r1, col: used.c1 },
            focus: { row: used.r2, col: used.c2 },
          });
        return;
      }
      if (key === "v" && e.shiftKey) {
        pasteValuesRef.current = true; // the paste event that follows reads this flag
        return;
      }
    }
    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
      e.preventDefault();
      openMenuAtFocus();
      return;
    }
    if (NAV_KEYS.has(e.key)) {
      e.preventDefault();
      const next = moveSelection(selection, e.key as NavKey, {
        shift: e.shiftKey,
        ctrl: mod,
        rows: extent.rows,
        cols: extent.cols,
      });
      setSelection(next);
      setReveal((prev) => ({ pos: next.focus, nonce: (prev?.nonce ?? 0) + 1 }));
      return;
    }
    if (e.key === "Tab") {
      e.preventDefault();
      gotoPos(
        clampPos(
          { row: selection.focus.row, col: selection.focus.col + (e.shiftKey ? -1 : 1) },
          extent.rows,
          extent.cols,
        ),
      );
      return;
    }
    if (e.key === "Enter" || e.key === "F2") {
      e.preventDefault();
      startEdit(selection.focus);
      return;
    }
    if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      const target = box;
      runMutation(selectedCount > 1 ? "Clear cells" : `Clear ${boxToA1(target)}`, (w) =>
        w.clearBox(activeName, target),
      );
      return;
    }
    if (e.key.length === 1 && !mod && !e.altKey) {
      e.preventDefault();
      startEdit(selection.focus, e.key);
    }
  };

  const onFormulaKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      commitDraft(e.shiftKey ? "up" : "down");
    } else if (e.key === "Tab") {
      e.preventDefault();
      commitDraft("right");
    } else if (e.key === "Escape") {
      e.preventDefault();
      cancelDraft();
    }
  };

  // ---- cell context menu ------------------------------------------------------------------------
  const closeMenu = useCallback(() => setMenu(null), []);

  /** Opens the menu under the active cell (keyboard: the ContextMenu key or Shift+F10). */
  const openMenuAtFocus = () => {
    const el = document.querySelector<HTMLElement>(
      `.sheet-grid [data-a1="${toA1(selection.focus.row, selection.focus.col)}"]`,
    );
    const rect = el?.getBoundingClientRect();
    setMenu({ x: rect ? rect.left : 120, y: rect ? rect.bottom : 120 });
  };

  /** Right-click: a cell outside the current selection becomes the selection first, as in Excel. */
  const onGridContextMenu = (pos: Pos, x: number, y: number) => {
    if (!boxContains(box, pos.row, pos.col)) setSelection(singleCell(pos.row, pos.col));
    setMenu({ x, y });
  };

  /** Copies the selection into this sheet's clipboard (the menu's Copy and Cut use it). */
  const copyBoxToClipboard = (target: Box) => {
    if (!wb) return;
    const tsv = wb
      .rowsOf(activeName, target)
      .map((r) => r.join("\t"))
      .join("\n");
    clipboardRef.current = { clip: wb.copy(activeName, target), tsv };
  };

  const menuItems = ((): SheetMenuItem[] => {
    const own = clipboardRef.current;
    const rows = box.r2 - box.r1 + 1;
    const cols = box.c2 - box.c1 + 1;
    const target = box;
    const plural = (n: number, word: string) => `${n} ${word}${n > 1 ? "s" : ""}`;
    return [
      {
        id: "cut",
        label: "Cut",
        shortcut: "Ctrl+X",
        disabled: draft !== null,
        onSelect: () => {
          copyBoxToClipboard(target);
          runMutation("Cut", (w) => w.clearBox(activeName, target));
        },
      },
      {
        id: "copy",
        label: "Copy",
        shortcut: "Ctrl+C",
        disabled: draft !== null,
        onSelect: () => copyBoxToClipboard(target),
      },
      {
        id: "paste",
        label: "Paste",
        shortcut: "Ctrl+V",
        disabled: own === null || draft !== null,
        onSelect: () => {
          if (own)
            runMutation("Paste", (w) => w.paste(activeName, target.r1, target.c1, own.clip, "all"));
        },
      },
      {
        id: "paste-values",
        label: "Paste values",
        shortcut: "Ctrl+Shift+V",
        disabled: own === null || draft !== null,
        onSelect: () => {
          if (own)
            runMutation("Paste values", (w) =>
              w.paste(activeName, target.r1, target.c1, own.clip, "values"),
            );
        },
      },
      { kind: "separator" },
      {
        id: "insert-rows",
        label: `Insert ${plural(rows, "row")} above`,
        onSelect: insertRows,
      },
      {
        id: "delete-rows",
        label: `Delete ${plural(rows, "row")}`,
        onSelect: deleteRows,
      },
      {
        id: "insert-cols",
        label: `Insert ${plural(cols, "column")} left`,
        onSelect: insertCols,
      },
      {
        id: "delete-cols",
        label: `Delete ${plural(cols, "column")}`,
        onSelect: deleteCols,
      },
      { kind: "separator" },
      {
        id: "clear",
        label: "Clear contents",
        shortcut: "Del",
        onSelect: () =>
          runMutation(selectedCount > 1 ? "Clear cells" : `Clear ${boxToA1(target)}`, (w) =>
            w.clearBox(activeName, target),
          ),
      },
    ];
  })();

  // ---- render ---------------------------------------------------------------------------------------
  if (load.kind === "loading" || !wb || !history) {
    if (load.kind === "blocked") {
      return (
        <Pane>
          <PaneHeader code={code} title="Spreadsheet" subtitle="Workspace not loaded" />
          <PaneBody>
            <div role="alert" className="sheet-banner sheet-banner--error">
              <strong>The saved workspace could not be loaded.</strong>
              <span>{load.message}</span>
              <span>Nothing was overwritten. Fix or move the file aside, then retry.</span>
              <button
                type="button"
                className="sheet-btn"
                onClick={() => setReloadKey((k) => k + 1)}
              >
                Retry load
              </button>
            </div>
          </PaneBody>
        </Pane>
      );
    }
    return (
      <Pane>
        <PaneHeader code={code} title="Spreadsheet" subtitle="Loading workspace" />
        <PaneBody>
          <p className="sheet-muted">Loading the saved workspace…</p>
        </PaneBody>
      </Pane>
    );
  }

  const sentCode = sentTableCode(wb, activeName);
  const focusRaw = wb.getCell(activeName, selection.focus.row, selection.focus.col)?.raw;
  const barValue = draft ? draft.text : draftOf(focusRaw);
  const selectionLabel = boxToA1(box);
  const hitLabel =
    findText === ""
      ? ""
      : hits.length === 0
        ? "No matches"
        : hitIndex >= 0
          ? `${hitIndex + 1} of ${hits.length}`
          : `${hits.length} ${hits.length === 1 ? "match" : "matches"}`;

  return (
    <Pane>
      <PaneHeader
        code={code}
        title="Spreadsheet"
        subtitle="Local workbook · autosaved on this machine"
        trailing={
          <span className="sheet-save" aria-live="polite">
            {saveLabel(save)}
          </span>
        }
      />
      <PaneBody>
        <div className="sheet-toolbar" role="toolbar" aria-label="Spreadsheet actions">
          <button
            type="button"
            className="sheet-btn"
            onClick={undo}
            disabled={!history.canUndo}
            title={history.undoLabel ? `Undo ${history.undoLabel}` : "Nothing to undo"}
          >
            {history.undoLabel ? `Undo ${history.undoLabel}` : "Undo"}
          </button>
          <button
            type="button"
            className="sheet-btn"
            onClick={redo}
            disabled={!history.canRedo}
            title={history.redoLabel ? `Redo ${history.redoLabel}` : "Nothing to redo"}
          >
            {history.redoLabel ? `Redo ${history.redoLabel}` : "Redo"}
          </button>
          <span className="sheet-sep" aria-hidden="true" />
          <button type="button" className="sheet-btn" onClick={insertRows}>
            Insert row
          </button>
          <button type="button" className="sheet-btn" onClick={deleteRows}>
            Delete row
          </button>
          <button type="button" className="sheet-btn" onClick={insertCols}>
            Insert column
          </button>
          <button type="button" className="sheet-btn" onClick={deleteCols}>
            Delete column
          </button>
          <span className="sheet-sep" aria-hidden="true" />
          <input
            id={`sheet-find-${activeName}`}
            className="sheet-input sheet-find"
            type="search"
            aria-label="Find in sheet"
            placeholder="Find in sheet"
            value={findText}
            onChange={(e) => {
              setFindText(e.target.value);
              setHitIndex(-1);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                gotoHit(e.shiftKey ? -1 : 1);
              }
            }}
          />
          <span className="sheet-hit-count" aria-live="polite">
            {hitLabel}
          </span>
          <button
            type="button"
            className="sheet-btn"
            onClick={() => gotoHit(-1)}
            disabled={hits.length === 0}
            aria-label="Previous match"
          >
            ↑
          </button>
          <button
            type="button"
            className="sheet-btn"
            onClick={() => gotoHit(1)}
            disabled={hits.length === 0}
            aria-label="Next match"
          >
            ↓
          </button>
          <button
            type="button"
            className="sheet-btn"
            aria-pressed={matchCase}
            onClick={() => setMatchCase((v) => !v)}
          >
            Match case
          </button>
          <button
            type="button"
            className="sheet-btn"
            aria-pressed={wholeCell}
            onClick={() => setWholeCell((v) => !v)}
          >
            Whole cell
          </button>
          <span className="sheet-sep" aria-hidden="true" />
          <button
            type="button"
            className="sheet-btn"
            aria-pressed={frozenTopRow}
            onClick={() => {
              setFrozenTopRow((v) => !v);
              touch();
            }}
          >
            Freeze top row
          </button>
          <label className="sheet-btn sheet-btn--file">
            {busy === "import" ? "Importing…" : "Import CSV or XLSX"}
            <input
              type="file"
              accept=".xlsx,.csv,.tsv,.txt"
              className="sr-only"
              onChange={onPickFile}
              disabled={busy !== null}
            />
          </label>
          {sentCode !== null ? (
            <span
              className="sheet-muted"
              title={`This table updates by itself when the ${sentCode} pane shows a newer table in this session`}
            >
              Follows {sentCode}
            </span>
          ) : null}
          <button type="button" className="sheet-btn" onClick={onExportCsv}>
            Export CSV
          </button>
          <button
            type="button"
            className="sheet-btn"
            onClick={onExportXlsx}
            disabled={busy !== null}
          >
            {busy === "export" ? "Exporting…" : "Export XLSX"}
          </button>
        </div>

        <div className="sheet-formula">
          <span className="sheet-formula__name" aria-label="Selected cell">
            {selectionLabel}
          </span>
          <span className="sheet-formula__fx" aria-hidden="true">
            fx
          </span>
          <input
            ref={formulaRef}
            className="sheet-input sheet-formula__input"
            aria-label="Formula bar"
            value={barValue}
            onFocus={() => {
              if (!draftRef.current)
                setDraftBoth({
                  row: selection.focus.row,
                  col: selection.focus.col,
                  text: draftOf(focusRaw),
                });
            }}
            onChange={(e) => {
              const d = draftRef.current ?? {
                row: selection.focus.row,
                col: selection.focus.col,
                text: "",
              };
              setDraftBoth({ ...d, text: e.target.value });
            }}
            onKeyDown={onFormulaKeyDown}
            onBlur={() => {
              if (draftRef.current) commitDraft("stay");
            }}
            placeholder="Type a value or a formula such as =SUM(A1:A10)"
          />
        </div>

        {message ? (
          <div role="alert" className="sheet-banner sheet-banner--error">
            <span>{message}</span>
            <button type="button" className="sheet-btn" onClick={() => setMessage(null)}>
              Dismiss
            </button>
          </div>
        ) : null}
        {notices.length > 0 ? (
          <div role="status" className="sheet-banner">
            {notices.map((n) => (
              <span key={n}>{n}</span>
            ))}
            <button type="button" className="sheet-btn" onClick={() => setNotices([])}>
              Dismiss
            </button>
          </div>
        ) : null}

        <SheetGrid
          ariaLabel={`Spreadsheet ${activeName}`}
          rowCount={extent.rows}
          colCount={extent.cols}
          colWidths={colWidths}
          frozenTopRow={frozenTopRow}
          cellAt={(r, c) => {
            const value = wb.getValue(activeName, r, c);
            return {
              text: wb.getText(activeName, r, c),
              isError: isError(value),
              isNumber: typeof value === "number",
            };
          }}
          selection={selection}
          editing={draft}
          reveal={reveal}
          onSelect={(pos, extend) =>
            setSelection((prev) =>
              extend ? { anchor: prev.anchor, focus: pos } : singleCell(pos.row, pos.col),
            )
          }
          onDragTo={(pos) => setSelection((prev) => ({ anchor: prev.anchor, focus: pos }))}
          onDragEnd={() => undefined}
          onStartEdit={(pos) => startEdit(pos)}
          onResizeColumn={(col, width) => {
            setWidths((prev) => ({
              ...prev,
              [activeName]: { ...(prev[activeName] ?? {}), [String(col)]: width },
            }));
            touch();
          }}
          onKeyDown={onGridKeyDown}
          onPaste={onPaste}
          onCopy={onCopy}
          onCut={onCut}
          onContextMenu={onGridContextMenu}
        />

        {menu !== null ? (
          <SheetContextMenu x={menu.x} y={menu.y} items={menuItems} onClose={closeMenu} />
        ) : null}

        <div className="sheet-tabs-row">
          <Tabs
            ariaLabel="Sheets"
            variant="underline"
            items={sheetNames.map((n) => ({ id: n, label: n }))}
            active={activeName}
            onChange={(id) => selectSheet(id)}
          />
          <div className="sheet-tabs-actions">
            {renaming !== null ? (
              <input
                ref={renameRef}
                className="sheet-input"
                aria-label="New sheet name"
                defaultValue={renaming}
                maxLength={31}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    finishRename(e.currentTarget.value);
                  } else if (e.key === "Escape") {
                    setRenaming(null);
                  }
                }}
                onBlur={() => setRenaming(null)}
              />
            ) : confirmDelete ? (
              <>
                <span className="sheet-muted">Delete {activeName}?</span>
                <button
                  type="button"
                  className="sheet-btn sheet-btn--danger"
                  onClick={deleteSheet}
                >
                  Confirm delete
                </button>
                <button
                  type="button"
                  className="sheet-btn"
                  onClick={() => setConfirmDelete(false)}
                >
                  Keep
                </button>
              </>
            ) : (
              <>
                <button type="button" className="sheet-btn" onClick={addSheet}>
                  Add sheet
                </button>
                <button type="button" className="sheet-btn" onClick={beginRename}>
                  Rename
                </button>
                <button
                  type="button"
                  className="sheet-btn"
                  onClick={() =>
                    sheetNames.length <= 1
                      ? setMessage(LAST_SHEET_MESSAGE)
                      : setConfirmDelete(true)
                  }
                >
                  Delete sheet
                </button>
              </>
            )}
          </div>
        </div>
      </PaneBody>
      <PaneFooter>
        <div className="sheet-statusbar" role="status" aria-label="Selection statistics">
          <span>
            {selectionLabel}
            {selectedCount > 1 ? ` · ${selectedCount.toLocaleString("en-US")} cells` : ""}
          </span>
          {!statsAllowed ? (
            <span>Statistics withheld above 50,000 cells</span>
          ) : stats && stats.count > 0 ? (
            <>
              <span>Sum {stats.numeric > 0 ? formatNumber(stats.sum) : "—"}</span>
              <span>
                Average {stats.average === null ? "—" : formatNumber(stats.average)}
              </span>
              <span>Count {stats.count}</span>
              {stats.nonNumeric > 0 ? <span>Text {stats.nonNumeric}</span> : null}
              {stats.errors > 0 ? (
                <span className="sheet-cell--error">Errors {stats.errors}</span>
              ) : null}
            </>
          ) : null}
          <span className="sheet-statusbar__spacer" />
          <span>{sheetNames.length === 1 ? "1 sheet" : `${sheetNames.length} sheets`}</span>
        </div>
      </PaneFooter>
    </Pane>
  );
}
