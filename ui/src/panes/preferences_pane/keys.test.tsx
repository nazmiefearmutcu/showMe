/**
 * Keys section: capture a combination, refuse a clash with the reason, and
 * reset. The capture reads the real keydown, so the saved binding is the one
 * the app's handler will match.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useKeymap } from "@/lib/keybindings";
import { KeysSection } from "./keys";

beforeEach(() => {
  localStorage.clear();
  useKeymap.getState().resetAll();
});
afterEach(() => cleanup());

function startCapture(label: string) {
  fireEvent.click(screen.getByRole("button", { name: `Change shortcut for ${label}` }));
  return screen.getByRole("button", { name: `Change shortcut for ${label}` });
}

describe("KeysSection", () => {
  it("lists every action with its current key", () => {
    render(<KeysSection />);
    expect(screen.getByTestId("key-row-toggle-sidebar")).toHaveTextContent("⌘B");
    expect(screen.getByTestId("key-row-split-vertical")).toHaveTextContent("⌘⇧\\");
  });

  it("captures a free combination and saves it", () => {
    render(<KeysSection />);
    const button = startCapture("Show or hide the sidebar");
    fireEvent.keyDown(button, { key: "g", metaKey: true, shiftKey: true });
    expect(useKeymap.getState().bindings["toggle-sidebar"]).toBe("Mod+Shift+G");
    expect(screen.getByTestId("key-row-toggle-sidebar")).toHaveTextContent("⌘⇧G");
    expect(screen.getByRole("status")).toHaveTextContent("Show or hide the sidebar: ⌘⇧G");
  });

  it("refuses a combination another action uses and says which one", () => {
    render(<KeysSection />);
    const button = startCapture("Show or hide the sidebar");
    fireEvent.keyDown(button, { key: "k", metaKey: true });
    expect(useKeymap.getState().bindings["toggle-sidebar"]).toBe("Mod+B");
    expect(screen.getByRole("alert")).toHaveTextContent(
      'already used by "Open the command palette"',
    );
  });

  it("cancels a capture with Escape", () => {
    render(<KeysSection />);
    const button = startCapture("Show or hide the sidebar");
    fireEvent.keyDown(button, { key: "Escape" });
    expect(useKeymap.getState().bindings["toggle-sidebar"]).toBe("Mod+B");
    expect(
      screen.getByRole("button", { name: "Change shortcut for Show or hide the sidebar" }),
    ).toHaveTextContent("Change");
  });

  it("asks for a modifier when a bare key is pressed", () => {
    render(<KeysSection />);
    const button = startCapture("Show or hide the sidebar");
    fireEvent.keyDown(button, { key: "g" });
    expect(screen.getByRole("alert")).toHaveTextContent(/Ctrl or Command/);
  });

  it("resets one action and all of them", () => {
    useKeymap.getState().setBinding("toggle-sidebar", "Mod+Shift+G");
    useKeymap.getState().setBinding("split-horizontal", "Mod+Shift+H");
    render(<KeysSection />);
    expect(screen.getByTestId("key-row-toggle-sidebar")).toHaveTextContent("(changed)");
    fireEvent.click(
      screen.getByRole("button", { name: "Reset shortcut for Show or hide the sidebar" }),
    );
    expect(useKeymap.getState().bindings["toggle-sidebar"]).toBe("Mod+B");
    expect(useKeymap.getState().overrides).toEqual({ "split-horizontal": "Mod+Shift+H" });
    fireEvent.click(screen.getByRole("button", { name: "Reset all to defaults" }));
    expect(useKeymap.getState().overrides).toEqual({});
  });
});
