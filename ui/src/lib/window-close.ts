/**
 * Last-window-close behaviour: quit showMe, or keep it running in the tray.
 *
 * The choice is saved in localStorage (a per-machine convenience) and pushed to
 * the Tauri shell with `set_close_behavior`, which is where the close event is
 * handled. The shell reads it at every close request, so the saved value is
 * re-sent at start-up. In a plain browser tab there is no window to close, so
 * the preference is kept but has no effect there.
 */
import { invoke, isInTauri } from "./tauri";

export const CLOSE_BEHAVIOUR_KEY = "showme.window.closeBehaviour";
export const CLOSE_BEHAVIOURS = ["quit", "hide"] as const;
export type CloseBehaviour = (typeof CLOSE_BEHAVIOURS)[number];
export const DEFAULT_CLOSE_BEHAVIOUR: CloseBehaviour = "quit";

export function readCloseBehaviour(): CloseBehaviour {
  try {
    const raw =
      typeof localStorage === "undefined"
        ? null
        : localStorage.getItem(CLOSE_BEHAVIOUR_KEY);
    return raw === "hide" || raw === "quit" ? raw : DEFAULT_CLOSE_BEHAVIOUR;
  } catch {
    return DEFAULT_CLOSE_BEHAVIOUR;
  }
}

/** Saves the choice and sends it to the shell. Returns false if the shell refused it. */
export async function writeCloseBehaviour(next: CloseBehaviour): Promise<boolean> {
  try {
    if (typeof localStorage !== "undefined")
      localStorage.setItem(CLOSE_BEHAVIOUR_KEY, next);
  } catch {
    // Blocked storage: the shell still gets the value for this run.
  }
  return pushToShell(next);
}

/** Sends the saved choice to the shell. Called once at start-up. */
export function syncCloseBehaviour(): Promise<boolean> {
  return pushToShell(readCloseBehaviour());
}

async function pushToShell(mode: CloseBehaviour): Promise<boolean> {
  if (!isInTauri()) return false;
  try {
    await invoke("set_close_behavior", { mode });
    return true;
  } catch {
    return false;
  }
}
