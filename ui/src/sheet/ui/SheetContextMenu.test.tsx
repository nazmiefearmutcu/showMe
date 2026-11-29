import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SheetContextMenu, type SheetMenuItem } from "./SheetContextMenu";

function items(onCut: () => void, onPaste: () => void): SheetMenuItem[] {
  return [
    { id: "cut", label: "Cut", shortcut: "Ctrl+X", onSelect: onCut },
    { id: "paste", label: "Paste", disabled: true, onSelect: onPaste },
    { kind: "separator" },
    { id: "clear", label: "Clear contents", onSelect: vi.fn() },
  ];
}

describe("SheetContextMenu", () => {
  it("lists its actions as menu items with shortcuts and separators", () => {
    render(
      <SheetContextMenu
        x={100}
        y={120}
        items={items(vi.fn(), vi.fn())}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByRole("menu", { name: "Cell actions" })).toBeTruthy();
    expect(screen.getAllByRole("menuitem")).toHaveLength(3);
    expect(screen.getByText("Ctrl+X")).toBeTruthy();
    expect(screen.getByRole("separator")).toBeTruthy();
  });

  it("runs the chosen action once and closes", () => {
    const onCut = vi.fn();
    const onClose = vi.fn();
    render(
      <SheetContextMenu x={100} y={120} items={items(onCut, vi.fn())} onClose={onClose} />,
    );
    fireEvent.click(screen.getByRole("menuitem", { name: /Cut/ }));
    expect(onCut).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("never runs a disabled item", () => {
    const onPaste = vi.fn();
    render(
      <SheetContextMenu
        x={100}
        y={120}
        items={items(vi.fn(), onPaste)}
        onClose={vi.fn()}
      />,
    );
    const paste = screen.getByRole("menuitem", { name: "Paste" }) as HTMLButtonElement;
    expect(paste.disabled).toBe(true);
    fireEvent.click(paste);
    expect(onPaste).not.toHaveBeenCalled();
  });

  it("closes on Escape and moves focus with the arrow keys", () => {
    const onClose = vi.fn();
    render(
      <SheetContextMenu
        x={100}
        y={120}
        items={items(vi.fn(), vi.fn())}
        onClose={onClose}
      />,
    );
    const menu = screen.getByRole("menu", { name: "Cell actions" });
    const cut = screen.getByRole("menuitem", { name: /Cut/ });
    cut.focus();
    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(document.activeElement?.textContent).toBe("Clear contents");
    fireEvent.keyDown(menu, { key: "Home" });
    expect(document.activeElement).toBe(cut);
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes when the user clicks outside it", () => {
    const onClose = vi.fn();
    render(
      <>
        <button type="button">outside</button>
        <SheetContextMenu
          x={100}
          y={120}
          items={items(vi.fn(), vi.fn())}
          onClose={onClose}
        />
      </>,
    );
    fireEvent.mouseDown(screen.getByText("outside"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
