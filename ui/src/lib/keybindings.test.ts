import { beforeEach, describe, expect, it } from "vitest";
import {
  KEY_ACTIONS,
  actionForBinding,
  bindingFromEvent,
  checkBinding,
  effectiveBindings,
  formatBinding,
  loadOverrides,
  matchAction,
  parseBinding,
  useKeymap,
} from "./keybindings";

function ev(init: Partial<KeyboardEvent> & { key: string }) {
  return {
    key: init.key,
    metaKey: init.metaKey ?? false,
    ctrlKey: init.ctrlKey ?? false,
    shiftKey: init.shiftKey ?? false,
    altKey: init.altKey ?? false,
  };
}

beforeEach(() => {
  localStorage.clear();
  useKeymap.getState().resetAll();
});

describe("bindingFromEvent", () => {
  it("builds the canonical form with Mod, Alt and Shift in that order", () => {
    expect(bindingFromEvent(ev({ key: "k", metaKey: true }))).toBe("Mod+K");
    expect(bindingFromEvent(ev({ key: "K", ctrlKey: true, shiftKey: true }))).toBe(
      "Mod+Shift+K",
    );
    expect(bindingFromEvent(ev({ key: "x", altKey: true, metaKey: true }))).toBe(
      "Mod+Alt+X",
    );
  });

  it("reads Shift+backslash (reported as |) as the backslash key", () => {
    expect(bindingFromEvent(ev({ key: "|", metaKey: true, shiftKey: true }))).toBe(
      "Mod+Shift+\\",
    );
  });

  it("returns null for a bare modifier", () => {
    expect(bindingFromEvent(ev({ key: "Shift", shiftKey: true }))).toBeNull();
    expect(bindingFromEvent(ev({ key: "Control", ctrlKey: true }))).toBeNull();
  });
});

describe("parseBinding", () => {
  it("accepts canonical bindings with Mod and refuses the rest", () => {
    expect(parseBinding("Mod+Shift+K")).toBe("Mod+Shift+K");
    expect(parseBinding("K")).toBeNull();
    expect(parseBinding("Shift+K")).toBeNull();
    expect(parseBinding("Mod+Mod+K")).toBeNull();
    expect(parseBinding("Mod+Hyper+K")).toBeNull();
    expect(parseBinding(42)).toBeNull();
  });
});

describe("matchAction", () => {
  it("maps the default keys to the same actions the app always had", () => {
    const map = effectiveBindings({});
    expect(matchAction(ev({ key: "b", metaKey: true }), map)?.id).toBe("toggle-sidebar");
    expect(matchAction(ev({ key: "K", ctrlKey: true }), map)?.id).toBe("command-palette");
    expect(matchAction(ev({ key: "j", metaKey: true }), map)?.id).toBe("open-agent");
    expect(matchAction(ev({ key: "w", metaKey: true }), map)?.id).toBe("close-pane");
    expect(matchAction(ev({ key: "\\", metaKey: true }), map)?.id).toBe("split-horizontal");
    expect(matchAction(ev({ key: "|", metaKey: true, shiftKey: true }), map)?.id).toBe(
      "split-vertical",
    );
  });

  it("does not match a key without the Mod modifier", () => {
    expect(matchAction(ev({ key: "b" }), effectiveBindings({}))).toBeNull();
  });
});

describe("checkBinding", () => {
  it("refuses a binding that another action already uses", () => {
    const check = checkBinding("toggle-sidebar", "Mod+K", effectiveBindings({}));
    expect(check.ok).toBe(false);
    expect(check.clashWith?.id).toBe("command-palette");
    expect(check.reason).toContain("already used");
  });

  it("allows an action to keep its own binding", () => {
    expect(checkBinding("command-palette", "Mod+K", effectiveBindings({}))).toEqual({
      ok: true,
    });
  });

  it("refuses standard editing shortcuts", () => {
    const check = checkBinding("toggle-sidebar", "Mod+C", effectiveBindings({}));
    expect(check.ok).toBe(false);
    expect(check.reason).toMatch(/standard editing shortcut/);
  });

  it("refuses a binding with no Mod key", () => {
    expect(checkBinding("toggle-sidebar", "Shift+Q", effectiveBindings({})).ok).toBe(false);
  });
});

describe("store", () => {
  it("saves an override, applies it, and resets it", () => {
    const { setBinding, resetBinding } = useKeymap.getState();
    expect(setBinding("toggle-sidebar", "Mod+Shift+B")).toEqual({ ok: true });
    expect(useKeymap.getState().bindings["toggle-sidebar"]).toBe("Mod+Shift+B");
    expect(loadOverrides()).toEqual({ "toggle-sidebar": "Mod+Shift+B" });
    resetBinding("toggle-sidebar");
    expect(useKeymap.getState().bindings["toggle-sidebar"]).toBe("Mod+B");
    expect(loadOverrides()).toEqual({});
  });

  it("does not save a refused binding", () => {
    const result = useKeymap.getState().setBinding("toggle-sidebar", "Mod+K");
    expect(result.ok).toBe(false);
    expect(useKeymap.getState().bindings["toggle-sidebar"]).toBe("Mod+B");
    expect(loadOverrides()).toEqual({});
  });

  it("drops malformed and unknown saved entries on load", () => {
    localStorage.setItem(
      "showme.keybindings.v1",
      JSON.stringify({
        "toggle-sidebar": "Mod+Shift+G",
        "command-palette": "bogus",
        ghost: "Mod+G",
      }),
    );
    expect(loadOverrides()).toEqual({ "toggle-sidebar": "Mod+Shift+G" });
  });

  it("drops a stored override that clashes with another action's binding on load", () => {
    // A saved override can collide with a default added in a later release,
    // or be edited by hand. The clash must not survive into the live keymap.
    localStorage.setItem(
      "showme.keybindings.v1",
      JSON.stringify({ "split-horizontal": "Mod+B", "open-agent": "Mod+Shift+J" }),
    );
    expect(loadOverrides()).toEqual({ "open-agent": "Mod+Shift+J" });
  });

  it("drops a stored override that is a reserved editing shortcut on load", () => {
    localStorage.setItem(
      "showme.keybindings.v1",
      JSON.stringify({ "command-palette": "Mod+C" }),
    );
    expect(loadOverrides()).toEqual({});
  });

  it("keeps the default for an action with no override", () => {
    const map = effectiveBindings({ "toggle-sidebar": "Mod+Shift+G" });
    for (const action of KEY_ACTIONS) {
      if (action.id !== "toggle-sidebar")
        expect(map[action.id]).toBe(action.defaultBinding);
    }
  });
});

describe("formatBinding and actionForBinding", () => {
  it("formats with symbols on macOS and words elsewhere", () => {
    expect(formatBinding("Mod+Shift+K", true)).toBe("⌘⇧K");
    expect(formatBinding("Mod+Shift+K", false)).toBe("Ctrl+Shift+K");
  });

  it("finds the action that owns a binding", () => {
    expect(actionForBinding("Mod+W", effectiveBindings({}))?.id).toBe("close-pane");
    expect(actionForBinding("Mod+G", effectiveBindings({}))).toBeUndefined();
  });
});
