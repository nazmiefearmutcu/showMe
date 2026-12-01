/**
 * Keyboard shortcut registry: the app's actions, their default keys, the user's
 * overrides, and the checks the editor runs before a key is accepted.
 *
 * A binding is a canonical string such as "Mod+Shift+K". "Mod" is Command on
 * macOS and Control elsewhere; the app treats the two the same, so a binding
 * saved on one platform works on the other. Only overrides are stored, so a
 * change to a default reaches every user who has not overridden it.
 */
import { create } from "zustand";

export interface KeyAction {
  id: string;
  label: string;
  defaultBinding: string;
}

/** Every shortcut the app handles globally. Keep ids stable: they are stored in overrides. */
export const KEY_ACTIONS: readonly KeyAction[] = [
  { id: "split-horizontal", label: "Split pane side by side", defaultBinding: "Mod+\\" },
  {
    id: "split-vertical",
    label: "Split pane top and bottom",
    defaultBinding: "Mod+Shift+\\",
  },
  { id: "toggle-sidebar", label: "Show or hide the sidebar", defaultBinding: "Mod+B" },
  { id: "command-palette", label: "Open the command palette", defaultBinding: "Mod+K" },
  { id: "open-agent", label: "Open the AGENT pane", defaultBinding: "Mod+J" },
  { id: "close-pane", label: "Close the focused pane", defaultBinding: "Mod+W" },
];

/** Standard text-editing and window shortcuts that a binding may never take. */
export const RESERVED_BINDINGS: readonly string[] = [
  "Mod+C",
  "Mod+V",
  "Mod+X",
  "Mod+A",
  "Mod+Z",
  "Mod+Shift+Z",
  "Mod+Y",
  "Mod+Q",
  "Mod+R",
  "Mod+T",
  "Mod+N",
  "Mod+Shift+Q",
  "Mod+Shift+W",
  "Mod+M",
  "Mod+H",
  "Mod+,",
];

const STORAGE_KEY = "showme.keybindings.v1";
const KEY_NAMES: Record<string, string> = {
  " ": "Space",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Escape: "Esc",
};
const MODIFIER_KEYS = new Set(["Control", "Meta", "Shift", "Alt", "AltGraph", "OS"]);

export type BindingMap = Record<string, string>;

export interface BindingCheck {
  ok: boolean;
  /** Plain-language reason when `ok` is false. */
  reason?: string;
  /** The action already using this binding, when there is a clash. */
  clashWith?: KeyAction;
}

/** The key part of a keyboard event as the registry names it, or null for a bare modifier. */
function keyName(e: Pick<KeyboardEvent, "key">): string | null {
  const raw = e.key ?? "";
  if (!raw || MODIFIER_KEYS.has(raw)) return null;
  if (raw === "|") return "\\"; // Shift+\ reports "|" on US layouts.
  if (KEY_NAMES[raw]) return KEY_NAMES[raw];
  if (raw.length === 1) return raw.toUpperCase();
  return raw;
}

/** Canonical binding for a keyboard event, or null when the event is a bare modifier or has no Mod key. */
export function bindingFromEvent(
  e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
): string | null {
  const key = keyName(e);
  if (!key) return null;
  const parts: string[] = [];
  if (e.metaKey || e.ctrlKey) parts.push("Mod");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  parts.push(key);
  return parts.join("+");
}

/** Parse a stored binding. Returns null for anything that is not a canonical binding with Mod. */
export function parseBinding(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 40) return null;
  const parts = value.split("+");
  const key = parts[parts.length - 1];
  const mods = parts.slice(0, -1);
  if (!key || !mods.includes("Mod")) return null;
  const allowed = new Set(["Mod", "Alt", "Shift"]);
  if (mods.some((m) => !allowed.has(m))) return null;
  if (new Set(mods).size !== mods.length) return null;
  return value;
}

/** Human form: "⌘⇧K" on macOS, "Ctrl+Shift+K" elsewhere. */
export function formatBinding(binding: string, isMac = detectMac()): string {
  const parts = binding.split("+");
  const key = parts[parts.length - 1];
  const mods = parts.slice(0, -1);
  if (isMac) {
    const sym: Record<string, string> = { Mod: "⌘", Alt: "⌥", Shift: "⇧" };
    return mods.map((m) => sym[m] ?? m).join("") + key;
  }
  const word: Record<string, string> = { Mod: "Ctrl", Alt: "Alt", Shift: "Shift" };
  return [...mods.map((m) => word[m] ?? m), key].join("+");
}

function detectMac(): boolean {
  try {
    return (
      typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || "")
    );
  } catch {
    return false;
  }
}

/** Which action (if any) a binding is assigned to, given the current map. */
export function actionForBinding(binding: string, map: BindingMap): KeyAction | undefined {
  return KEY_ACTIONS.find((a) => (map[a.id] ?? a.defaultBinding) === binding);
}

/** Check a candidate binding for an action before it is saved. */
export function checkBinding(
  actionId: string,
  binding: string,
  map: BindingMap,
): BindingCheck {
  if (!parseBinding(binding)) {
    return {
      ok: false,
      reason: "Use Ctrl or Command with a key, for example Ctrl+Shift+K.",
    };
  }
  if (RESERVED_BINDINGS.includes(binding)) {
    return {
      ok: false,
      reason: `${formatBinding(binding)} is a standard editing shortcut and cannot be used.`,
    };
  }
  const clash = KEY_ACTIONS.find(
    (a) => a.id !== actionId && (map[a.id] ?? a.defaultBinding) === binding,
  );
  if (clash) {
    return {
      ok: false,
      reason: `${formatBinding(binding)} is already used by "${clash.label}".`,
      clashWith: clash,
    };
  }
  return { ok: true };
}

/** Overrides only: entries that equal the default are dropped. */
function cleanOverrides(map: BindingMap): BindingMap {
  const out: BindingMap = {};
  for (const action of KEY_ACTIONS) {
    const value = map[action.id];
    if (value && value !== action.defaultBinding) out[action.id] = value;
  }
  return out;
}

/**
 * Overrides that may be used when loading: a reserved editing shortcut, or a
 * binding that another action also resolves to, is dropped so the action falls
 * back to its default and no key is ever silently shared. Saved data can go
 * stale (a later release adds a default that collides with an old override).
 */
function usableOverrides(map: BindingMap): BindingMap {
  const effective = effectiveBindings(map);
  const out: BindingMap = {};
  for (const action of KEY_ACTIONS) {
    const value = map[action.id];
    if (!value || value === action.defaultBinding) continue;
    if (RESERVED_BINDINGS.includes(value)) continue;
    const shared = KEY_ACTIONS.some((o) => o.id !== action.id && effective[o.id] === value);
    if (shared) continue;
    out[action.id] = value;
  }
  return out;
}

/** The effective binding for every action (defaults plus overrides). */
export function effectiveBindings(overrides: BindingMap): BindingMap {
  const out: BindingMap = {};
  for (const action of KEY_ACTIONS)
    out[action.id] = overrides[action.id] ?? action.defaultBinding;
  return out;
}

/** Read saved overrides. Unknown actions and malformed bindings are dropped. */
export function loadOverrides(): BindingMap {
  try {
    const raw =
      typeof localStorage === "undefined" ? null : localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const data = JSON.parse(raw) as Record<string, unknown>;
    const out: BindingMap = {};
    for (const action of KEY_ACTIONS) {
      const parsed = parseBinding(data[action.id]);
      if (parsed) out[action.id] = parsed;
    }
    return usableOverrides(out);
  } catch {
    return {};
  }
}

function saveOverrides(overrides: BindingMap): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cleanOverrides(overrides)));
  } catch {
    // Storage blocked: the keys still work for this session.
  }
}

/** The action a keyboard event triggers, or null. */
export function matchAction(
  e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
  map: BindingMap,
): KeyAction | null {
  const binding = bindingFromEvent(e);
  if (!binding) return null;
  return KEY_ACTIONS.find((a) => (map[a.id] ?? a.defaultBinding) === binding) ?? null;
}

interface KeymapState {
  overrides: BindingMap;
  /** Effective binding for each action. */
  bindings: BindingMap;
  setBinding: (actionId: string, binding: string) => BindingCheck;
  resetBinding: (actionId: string) => void;
  resetAll: () => void;
}

const initialOverrides = loadOverrides();

export const useKeymap = create<KeymapState>((set, get) => ({
  overrides: initialOverrides,
  bindings: effectiveBindings(initialOverrides),
  setBinding: (actionId, binding) => {
    const check = checkBinding(actionId, binding, get().bindings);
    if (!check.ok) return check;
    const overrides = { ...get().overrides, [actionId]: binding };
    saveOverrides(overrides);
    set({ overrides: cleanOverrides(overrides), bindings: effectiveBindings(overrides) });
    return { ok: true };
  },
  resetBinding: (actionId) => {
    const overrides = { ...get().overrides };
    delete overrides[actionId];
    saveOverrides(overrides);
    set({ overrides: cleanOverrides(overrides), bindings: effectiveBindings(overrides) });
  },
  resetAll: () => {
    saveOverrides({});
    set({ overrides: {}, bindings: effectiveBindings({}) });
  },
}));
