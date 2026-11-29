import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { OpenInMenu, openInRoute, OPEN_IN_TARGETS } from "./PORT.open-menu";

const navigateMock = vi.fn();
vi.mock("@/lib/router", () => ({ navigate: (to: string) => navigateMock(to) }));

afterEach(() => {
  cleanup();
  navigateMock.mockReset();
});

describe("OpenInMenu", () => {
  it("offers CHART, PERF and BETA and stays closed until asked", () => {
    render(<OpenInMenu symbol="AAPL" />);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open AAPL in another screen" }));
    const items = screen.getAllByRole("menuitem").map((el) => el.textContent?.trim());
    expect(items).toEqual(["Chart CHART", "Performance PERF", "Beta BETA"]);
    expect(OPEN_IN_TARGETS.map((t) => t.code)).toEqual(["CHART", "PERF", "BETA"]);
  });

  it("navigates to the symbol screen and closes on selection", () => {
    render(<OpenInMenu symbol="MSFT" />);
    fireEvent.click(screen.getByRole("button", { name: "Open MSFT in another screen" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Beta/ }));
    expect(navigateMock).toHaveBeenCalledWith("/symbol/MSFT/BETA");
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("closes on Escape without navigating", () => {
    render(<OpenInMenu symbol="NVDA" />);
    const trigger = screen.getByRole("button", { name: "Open NVDA in another screen" });
    fireEvent.click(trigger);
    fireEvent.keyDown(trigger.parentElement as HTMLElement, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it("builds the symbol route for a target", () => {
    expect(openInRoute("BRK.B", "CHART")).toBe("/symbol/BRK.B/CHART");
  });
});
