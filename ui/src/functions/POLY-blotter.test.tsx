/**
 * POLY open-orders blotter — not-connected state.
 *
 * Prediction-market orders need a signed Polymarket account that showMe does
 * not have, so the blotter must state that, name the requirement, and expose
 * no cancel / amend / cancel-all controls.
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { POLYBlotter } from "./POLY-blotter";

afterEach(() => cleanup());

describe("POLYBlotter", () => {
  it("shows an explicit not-connected state naming the signed account requirement", () => {
    render(<POLYBlotter />);
    const section = screen.getByTestId("poly-blotter");
    expect(within(section).getByText("Open orders")).toBeTruthy();
    expect(within(section).getAllByText("not connected").length).toBeGreaterThan(0);
    expect(within(section).getByText("Polymarket account not connected")).toBeTruthy();
    expect(within(section).getByText(/signed Polymarket account/)).toBeTruthy();
  });

  it("renders no cancel, amend or cancel-all controls", () => {
    render(<POLYBlotter />);
    const section = screen.getByTestId("poly-blotter");
    expect(within(section).queryAllByRole("button")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: /cancel/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /amend/i })).toBeNull();
  });

  it("reports the as-of as a gap rather than a timestamp", () => {
    render(<POLYBlotter />);
    const section = screen.getByTestId("poly-blotter");
    expect(within(section).getByText("—")).toBeTruthy();
  });
});
