import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { HomeGrid } from "./HomeGrid";

describe("HomeGrid mount", () => {
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
  });

  it("is collapsed by default and reveals the grid when opened", () => {
    render(<HomeGrid />);
    const disclosure = screen.getByTestId("home-grid-disclosure") as HTMLDetailsElement;
    expect(disclosure.open).toBe(false);
    disclosure.open = true;
    expect(screen.getByTestId("home-grid")).toBeInTheDocument();
    expect(screen.getByTestId("grid-widget-brief")).toBeInTheDocument();
  });
});
