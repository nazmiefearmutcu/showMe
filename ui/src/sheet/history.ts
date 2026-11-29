import type { Workbook, WorkbookSnapshot } from "./workbook";

interface Entry {
  readonly label: string;
  readonly state: WorkbookSnapshot;
}

/**
 * Undo and redo for a workbook. Each mutation is recorded as a labelled snapshot of the
 * state before it, so the menu can say "Undo Edit B3" or "Undo Delete row".
 * A mutation that throws leaves the workbook and the stacks unchanged.
 */
export class SheetHistory {
  private readonly wb: Workbook;
  private readonly limit: number;
  private undos: Entry[] = [];
  private redos: Entry[] = [];

  constructor(wb: Workbook, limit = 200) {
    this.wb = wb;
    this.limit = limit;
  }

  /** Runs `mutate` on the workbook and records it under `label`. Redo history is discarded. */
  run(label: string, mutate: (wb: Workbook) => void): void {
    const before = this.wb.snapshot();
    try {
      mutate(this.wb);
    } catch (e) {
      this.wb.restore(before);
      throw e;
    }
    this.undos.push({ label, state: before });
    if (this.undos.length > this.limit) this.undos.shift();
    this.redos = [];
  }

  get canUndo(): boolean {
    return this.undos.length > 0;
  }

  get canRedo(): boolean {
    return this.redos.length > 0;
  }

  get undoLabel(): string | undefined {
    return this.undos[this.undos.length - 1]?.label;
  }

  get redoLabel(): string | undefined {
    return this.redos[this.redos.length - 1]?.label;
  }

  /** Reverts the last recorded mutation. Returns its label, or undefined when there is nothing to undo. */
  undo(): string | undefined {
    const entry = this.undos.pop();
    if (!entry) return undefined;
    this.redos.push({ label: entry.label, state: this.wb.snapshot() });
    this.wb.restore(entry.state);
    return entry.label;
  }

  /** Re-applies the last undone mutation. Returns its label, or undefined when there is nothing to redo. */
  redo(): string | undefined {
    const entry = this.redos.pop();
    if (!entry) return undefined;
    this.undos.push({ label: entry.label, state: this.wb.snapshot() });
    this.wb.restore(entry.state);
    return entry.label;
  }

  clear(): void {
    this.undos = [];
    this.redos = [];
  }
}
