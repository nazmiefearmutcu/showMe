/**
 * Spreadsheet engine: pure TypeScript, no DOM or React. The SHEET pane (Phase B) sits on top of it.
 */
export {
  boxCellCount,
  boxContains,
  boxOf,
  boxToA1,
  colToLetters,
  lettersToCol,
  MAX_COLS,
  MAX_ROWS,
  parseCellPart,
  toA1,
} from "./address";
export type { Box, CellPart } from "./address";
export {
  compareScalars,
  ERROR_CODES,
  err,
  formatNumber,
  formatValue,
  isError,
  isMatrix,
  Matrix,
  parseNumberText,
  SheetError,
  toBool,
  toNumber,
  toText,
} from "./values";
export type { ErrorCode, EvalValue, Scalar } from "./values";
export { FormulaParseError } from "./formula/ast";
export type { BinOp, Node } from "./formula/ast";
export { parseFormula } from "./formula/parse";
export { formatFormula } from "./formula/format";
export { evaluate, evaluateScalar } from "./formula/evaluate";
export type { EvalEnv, Resolver } from "./formula/evaluate";
export { lookupFunction, supportedFunctionNames } from "./functions";
export { SheetHistory } from "./history";
export { parseCsv, detectDelimiter, toCsv } from "./csv";
export type { Delimiter } from "./csv";
export { selectionStats } from "./selection-stats";
export type { SelectionStats } from "./selection-stats";
export {
  parseInput,
  sheetKeyOf,
  SheetOpError,
  validateSheetName,
  Workbook,
} from "./workbook";
export type {
  CellView,
  Clip,
  ClipCell,
  FindHit,
  FindOptions,
  RawInput,
  WorkbookOptions,
  WorkbookSnapshot,
} from "./workbook";
