/**
 * PORT close-preview currency: the Notional, Exit and Realized P&L of a close are in the
 * record's own currency. A record with no currency is a plain number: never dollars.
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { ClosePreviewPanel } from "./PORT";

function preview(currency: string | null | undefined) {
  const record: Record<string, unknown> = {
    symbol: "ASML",
    quantity: 10,
    exit_price: 700.5,
    market_value: 7005,
    realized_pnl: 120,
  };
  if (currency !== undefined) record.currency = currency;
  return {
    dry_run: true,
    remaining_positions: 2,
    record,
  } as never;
}

afterEach(() => cleanup());

describe("PORT close preview currency", () => {
  it("shows Notional, Exit and P&L in the record's declared currency", () => {
    const { container } = render(
      <ClosePreviewPanel preview={preview("EUR")} error={null} />,
    );
    const text = container.textContent ?? "";
    expect(text).toContain("700.50 EUR");
    expect(text).toContain("€7.01K");
    expect(text).not.toContain("$");
  });

  it("shows a USD record with the dollar symbol", () => {
    const { container } = render(
      <ClosePreviewPanel preview={preview("USD")} error={null} />,
    );
    const text = container.textContent ?? "";
    expect(text).toContain("$7.01K");
    expect(text).toContain("$700.50");
  });

  it("shows an undeclared record as plain numbers, never dollars", () => {
    const { container } = render(
      <ClosePreviewPanel preview={preview(null)} error={null} />,
    );
    const text = container.textContent ?? "";
    expect(text).toContain("7.01K");
    expect(text).toContain("700.50");
    expect(text).not.toContain("$");
    expect(text).not.toContain("EUR");
  });
});
