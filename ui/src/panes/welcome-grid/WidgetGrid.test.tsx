import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { WidgetGrid } from "./WidgetGrid";
import { HOME_REFRESH_EVENT, currentHomeRefreshEpoch } from "./home-refresh";
import { layoutStorageKey, loadLayout } from "./layout-store";

function widgetEl(id: string): HTMLElement {
  return screen.getByTestId(`grid-widget-${id}`);
}

describe("WidgetGrid", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });
  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it("renders the default Overview template with honest placeholders", () => {
    render(<WidgetGrid scope="alice" />);
    expect(widgetEl("ticker-strip")).toBeInTheDocument();
    expect(widgetEl("brief")).toHaveAttribute("data-w", "6");
    expect(screen.getByTestId("grid-placeholder-brief")).toHaveTextContent(
      "not connected yet",
    );
  });

  it("uses renderWidget bodies when the host supplies them", () => {
    render(
      <WidgetGrid
        scope="alice"
        renderWidget={(kind) => (kind === "brief" ? <span>live brief</span> : undefined)}
      />,
    );
    expect(screen.getByText("live brief")).toBeInTheDocument();
  });

  it("does not allow arrow-key moves outside customize mode", () => {
    render(<WidgetGrid scope="alice" />);
    const before = widgetEl("brief").getAttribute("data-x");
    fireEvent.keyDown(widgetEl("brief"), { key: "ArrowRight" });
    expect(widgetEl("brief")).toHaveAttribute("data-x", before);
  });

  it("moves the focused widget one cell with arrow keys and saves it", () => {
    render(<WidgetGrid scope="alice" />);
    fireEvent.click(screen.getByTestId("grid-customize"));
    fireEvent.keyDown(widgetEl("brief"), { key: "ArrowRight" });
    expect(widgetEl("brief")).toHaveAttribute("data-x", "1");
    expect(loadLayout("alice").items.find((it) => it.id === "brief")?.x).toBe(1);
  });

  it("resizes with Shift plus arrow keys", () => {
    render(<WidgetGrid scope="alice" />);
    fireEvent.click(screen.getByTestId("grid-customize"));
    fireEvent.keyDown(widgetEl("brief"), { key: "ArrowDown", shiftKey: true });
    expect(widgetEl("brief")).toHaveAttribute("data-h", "9");
  });

  it("removes a widget in customize mode", () => {
    render(<WidgetGrid scope="alice" />);
    fireEvent.click(screen.getByTestId("grid-customize"));
    fireEvent.click(screen.getByTestId("grid-remove-movers"));
    expect(screen.queryByTestId("grid-widget-movers")).toBeNull();
  });

  it("adds a widget from the picker", () => {
    render(<WidgetGrid scope="alice" />);
    fireEvent.click(screen.getByTestId("grid-customize"));
    fireEvent.click(screen.getByTestId("grid-add-toggle"));
    const picker = screen.getByTestId("grid-picker");
    expect(within(picker).queryByText("Status and clock")).not.toBeNull();
    fireEvent.click(screen.getByTestId("grid-add-status-clock"));
    expect(screen.getByTestId("grid-widget-status-clock")).toBeInTheDocument();
    expect(screen.queryByTestId("grid-add-status-clock")).toBeNull();
  });

  it("applies a template from its preview card", () => {
    render(<WidgetGrid scope="alice" />);
    fireEvent.click(screen.getByTestId("grid-customize"));
    fireEvent.click(screen.getByTestId("grid-add-toggle"));
    fireEvent.click(screen.getByTestId("grid-apply-minimal"));
    expect(screen.queryByTestId("grid-widget-brief")).toBeNull();
    expect(screen.getByTestId("grid-widget-status-clock")).toBeInTheDocument();
    expect(
      loadLayout("alice")
        .items.map((it) => it.id)
        .sort(),
    ).toEqual(["status-clock", "ticker-strip"]);
  });

  it("reset restores the saved default and clears storage", () => {
    render(<WidgetGrid scope="alice" />);
    fireEvent.click(screen.getByTestId("grid-customize"));
    fireEvent.click(screen.getByTestId("grid-remove-movers"));
    expect(window.localStorage.getItem(layoutStorageKey("alice"))).not.toBeNull();
    fireEvent.click(screen.getByTestId("grid-reset"));
    expect(screen.getByTestId("grid-widget-movers")).toBeInTheDocument();
  });

  it("refresh all advances the epoch and broadcasts the refresh event", () => {
    const listener = vi.fn();
    window.addEventListener(HOME_REFRESH_EVENT, listener);
    try {
      render(<WidgetGrid scope="alice" />);
      const before = currentHomeRefreshEpoch();
      fireEvent.click(screen.getByTestId("grid-refresh-all"));
      expect(currentHomeRefreshEpoch()).toBe(before + 1);
      expect(listener).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener(HOME_REFRESH_EVENT, listener);
    }
  });

  it("keeps widget labels and keyboard hints on each tile", () => {
    render(<WidgetGrid scope="alice" />);
    fireEvent.click(screen.getByTestId("grid-customize"));
    const label = widgetEl("brief").getAttribute("aria-label") ?? "";
    expect(label).toContain("Brief");
    expect(label).toContain("Arrow keys move");
  });
});
