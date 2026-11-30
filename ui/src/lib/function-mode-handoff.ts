/**
 * One-shot hand-off of a pane's sub-mode across navigation (quant-deep-agent-factor-mining and the
 * universe signal table, wave 6).
 *
 * A link such as "Factor IC" in the QLAB signals table opens QLAB on a specific tool and symbol. The
 * route itself carries only the code and symbol, so the requested mode is queued here, the target
 * pane takes it once and clears it. The value lives in sessionStorage, is ignored when older than
 * one minute, and every access is wrapped so a blocked store degrades to "no hand-off".
 */

export const FUNCTION_MODE_HANDOFF_KEY = "showme.fn-mode-handoff";
/** Fired on window after a hand-off is queued, so a pane that is already mounted can take it. */
export const FUNCTION_MODE_HANDOFF_EVENT = "showme:fn-mode-handoff";
const MAX_AGE_MS = 60_000;

export interface FunctionModeHandoff {
  code: string;
  mode: string;
  symbol: string | null;
  at: number;
}

/** Queues a mode for one function code (and optionally a symbol) and notifies a mounted pane. */
export function queueFunctionMode(
  code: string,
  mode: string,
  symbol?: string | null,
): void {
  const handoff: FunctionModeHandoff = {
    code: code.toUpperCase(),
    mode,
    symbol: symbol ?? null,
    at: Date.now(),
  };
  try {
    sessionStorage.setItem(FUNCTION_MODE_HANDOFF_KEY, JSON.stringify(handoff));
  } catch {
    // Storage blocked: the pane still opens, on its default mode.
  }
  try {
    window.dispatchEvent(new Event(FUNCTION_MODE_HANDOFF_EVENT));
  } catch {
    // No window event support: a pane mounted later still reads the stored hand-off.
  }
}

function isHandoff(value: unknown): value is FunctionModeHandoff {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.code === "string" &&
    typeof v.mode === "string" &&
    typeof v.at === "number" &&
    (v.symbol === null || typeof v.symbol === "string" || v.symbol === undefined)
  );
}

/**
 * Takes the queued mode for `code` and clears it. Returns null when nothing is queued for this code,
 * when the queued one is older than a minute, or when storage is unavailable. A hand-off for another
 * code is left in place for its own pane.
 */
export function takeFunctionMode(code: string): FunctionModeHandoff | null {
  try {
    const raw = sessionStorage.getItem(FUNCTION_MODE_HANDOFF_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isHandoff(parsed) || parsed.code !== code.toUpperCase()) return null;
    sessionStorage.removeItem(FUNCTION_MODE_HANDOFF_KEY);
    if (Date.now() - parsed.at > MAX_AGE_MS) return null;
    return { ...parsed, symbol: parsed.symbol ?? null };
  } catch {
    return null;
  }
}
