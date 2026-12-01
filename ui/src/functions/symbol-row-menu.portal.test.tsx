/**
 * The row menu renders into document.body, not inside the host pane, so a
 * transformed or overflow-clipped ancestor cannot clip or offset a fixed menu.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/router", () => ({ navigate: vi.fn() }));
import { SymbolRowMenu } from "./symbol-row-menu";
import { resetWatchlistStoreForTests } from "@/lib/watchlist";

afterEach(() => {
  cleanup();
});

describe("SymbolRowMenu — portal", () => {
  it("mounts the menu on document.body even when rendered inside a transformed host", () => {
    resetWatchlistStoreForTests();
    const { container } = render(
      <div style={{ transform: "translateZ(0)", overflow: "hidden" }} data-testid="host">
        <SymbolRowMenu symbol="MSFT" anchor={{ x: 10, y: 10 }} onClose={() => undefined} />
      </div>,
    );
    const menu = screen.getByRole("menu", { name: "Actions for MSFT" });
    expect(container.contains(menu)).toBe(false);
    expect(document.body.contains(menu)).toBe(true);
    expect(menu.parentElement).toBe(document.body);
  });

  it("still closes on Escape from the portalled menu", () => {
    resetWatchlistStoreForTests();
    const onClose = vi.fn();
    render(<SymbolRowMenu symbol="MSFT" anchor={{ x: 10, y: 10 }} onClose={onClose} />);
    const menu = screen.getByRole("menu", { name: "Actions for MSFT" });
    fireEvent.keyDown(menu, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });
});
