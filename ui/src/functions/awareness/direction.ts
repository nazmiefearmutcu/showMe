import { useCallback, useState } from "react";

/**
 * Reading direction for headline and summary text in the awareness lists.
 *
 * "auto" detects each headline from its letters (Arabic, Hebrew, Persian, Urdu and other
 * right-to-left scripts set dir="rtl"; everything else is left-to-right). "ltr" and "rtl"
 * force the direction for the whole list. The choice is a per-pane convenience and is kept
 * in localStorage; when storage is unavailable the pane simply starts on "auto".
 */
export type TextDirectionMode = "auto" | "ltr" | "rtl";
export const TEXT_DIRECTION_MODES: readonly TextDirectionMode[] = ["auto", "ltr", "rtl"];

const DIRECTION_LABEL: Record<TextDirectionMode, string> = {
  auto: "Auto",
  ltr: "LTR",
  rtl: "RTL",
};
export function directionModeLabel(mode: TextDirectionMode): string {
  return DIRECTION_LABEL[mode];
}

// Arabic (incl. Persian, Urdu, Arabic Supplement), Syriac, Thaana, NKo, Hebrew, Arabic
// presentation forms A and B. Letters only; digits and punctuation are direction-neutral.
const RTL_LETTER = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/u;
const LETTER = /\p{L}/u;

/** "rtl" when right-to-left letters outnumber other letters, otherwise "ltr". */
export function detectTextDirection(text: string | null | undefined): "ltr" | "rtl" {
  if (!text) return "ltr";
  let rtl = 0;
  let other = 0;
  for (const ch of text) {
    if (!LETTER.test(ch)) continue;
    if (RTL_LETTER.test(ch)) rtl += 1;
    else other += 1;
  }
  return rtl > other ? "rtl" : "ltr";
}

/** The dir attribute to render for one string under the pane's mode. */
export function directionFor(
  mode: TextDirectionMode,
  text: string | null | undefined,
): "ltr" | "rtl" {
  if (mode === "ltr" || mode === "rtl") return mode;
  return detectTextDirection(text);
}

export function directionStorageKey(paneCode: string): string {
  return `aw.dir.${paneCode.toUpperCase()}`;
}

export function readDirectionMode(paneCode: string): TextDirectionMode {
  try {
    const raw = globalThis.localStorage?.getItem(directionStorageKey(paneCode));
    return raw === "ltr" || raw === "rtl" || raw === "auto" ? raw : "auto";
  } catch {
    return "auto";
  }
}

function writeDirectionMode(paneCode: string, mode: TextDirectionMode): void {
  try {
    globalThis.localStorage?.setItem(directionStorageKey(paneCode), mode);
  } catch {
    // Storage blocked (private window, quota): the in-memory choice still applies.
  }
}

/** Per-pane direction override, persisted per pane code. */
export function useTextDirection(
  paneCode: string,
): [TextDirectionMode, (mode: TextDirectionMode) => void] {
  const [mode, setMode] = useState<TextDirectionMode>(() => readDirectionMode(paneCode));
  const update = useCallback(
    (next: TextDirectionMode) => {
      setMode(next);
      writeDirectionMode(paneCode, next);
    },
    [paneCode],
  );
  return [mode, update];
}
