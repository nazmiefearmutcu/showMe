import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SendToSheetButton } from "./SendToSheetButton";
import { __resetSheetBridgeForTests, takeQueuedSheetImports } from "./bridge";

const base = {
  sourceCode: "DVD",
  title: "Dividends",
  headers: ["Ex-date", "Amount"],
  rows: [["2026-03-01", 0.25]],
};

beforeEach(() => __resetSheetBridgeForTests());
afterEach(() => cleanup());

describe("SendToSheetButton", () => {
  it("queues a stamped sheet for the SHEET pane when clicked", () => {
    render(<SendToSheetButton {...base} asOf="2026-11-29T09:30:00.000Z" />);
    fireEvent.click(screen.getByRole("button", { name: "Send DVD table to SHEET" }));
    expect(screen.getByRole("status").textContent).toBe("Sent to SHEET");
    const queued = takeQueuedSheetImports();
    expect(queued).toHaveLength(1);
    expect(queued[0].sourceCode).toBe("DVD");
    expect(queued[0].rows[0]).toEqual(["Source", "DVD"]);
  });

  it("explains why a table without an as-of time was not sent", () => {
    render(<SendToSheetButton {...base} asOf="" />);
    fireEvent.click(screen.getByRole("button", { name: "Send DVD table to SHEET" }));
    expect(screen.getByRole("status").textContent).toMatch(/no valid as-of time/);
    expect(takeQueuedSheetImports()).toHaveLength(0);
  });
});
