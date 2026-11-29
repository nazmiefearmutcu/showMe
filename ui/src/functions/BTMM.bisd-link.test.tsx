/**
 * BTMM → BISD link. The BTMM footer offers a jump to the BIS datasets pane
 * (credit, property prices, debt securities). It must open BISD through the
 * canonical function-target path and never fetch anything itself.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const openFunctionTarget = vi.fn();

vi.mock("@/lib/palette-actions", () => ({
  openFunctionTarget: (...args: unknown[]) => openFunctionTarget(...args),
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: () => ({
    state: "idle",
    data: undefined,
    error: undefined,
    refetch: vi.fn(),
  }),
}));

import { BTMMPane } from "./BTMM";

afterEach(() => {
  cleanup();
  openFunctionTarget.mockReset();
});

describe("BTMM → BISD link", () => {
  it("offers a BIS datasets link in the footer", () => {
    render(<BTMMPane code="BTMM" />);
    expect(screen.getByRole("button", { name: /open bis datasets/i })).toBeTruthy();
  });

  it("opens the BISD pane through openFunctionTarget when clicked", () => {
    render(<BTMMPane code="BTMM" />);
    fireEvent.click(screen.getByRole("button", { name: /open bis datasets/i }));
    expect(openFunctionTarget).toHaveBeenCalledWith("BISD");
  });
});
