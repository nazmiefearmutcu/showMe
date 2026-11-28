import { describe, expect, it } from "vitest";
import type { PortfolioGroup } from "@/lib/portfolio-store";
import { buildPositionLines, symbolKey } from "./position-lines";

function group(partial: Partial<PortfolioGroup>): PortfolioGroup {
  return {
    credential_id: "c1",
    exchange_id: "binance",
    account_label: "main",
    permissions: ["read", "trade"],
    account: null,
    positions: [],
    orders: [],
    error: null,
    ...partial,
  };
}

describe("symbolKey", () => {
  it("folds venue spellings to one key", () => {
    expect(symbolKey("BTC/USDT:USDT")).toBe("BTCUSDT");
    expect(symbolKey("btc-usdt")).toBe("BTCUSDT");
    expect(symbolKey("BTCUSDT")).toBe("BTCUSDT");
    expect(symbolKey("THYAO.IS")).toBe("THYAO.IS");
  });
});

describe("buildPositionLines", () => {
  it("draws a long entry with its live move and skips other symbols", () => {
    const lines = buildPositionLines(
      "BTCUSDT",
      [
        group({
          positions: [
            { symbol: "BTC/USDT", side: "long", quantity: 0.5, entry_price: 60000 },
            { symbol: "ETH/USDT", side: "long", quantity: 2, entry_price: 3000 },
          ],
        }),
      ],
      63000,
    );
    expect(lines).toEqual([{ price: 60000, label: "LONG 0.5 +5.00%", color: "var(--positive)" }]);
  });

  it("measures a short's move against the entry and falls back to the broker mark", () => {
    const [line] = buildPositionLines("AAPL", [
      group({ positions: [{ symbol: "AAPL", side: "sell", quantity: 10, entry_price: 200, current_price: 190 }] }),
    ]);
    expect(line).toEqual({ price: 200, label: "SHORT 10 +5.00%", color: "var(--negative)" });
  });

  it("never invents a level: no entry price, no line", () => {
    expect(
      buildPositionLines("AAPL", [
        group({ positions: [{ symbol: "AAPL", side: "buy", quantity: 3, entry_price: null }] }),
      ]),
    ).toEqual([]);
  });

  it("draws working limit and stop orders with remaining size, ignoring filled ones", () => {
    const lines = buildPositionLines("BTCUSDT", [
      group({
        orders: [
          {
            symbol: "BTC/USDT",
            side: "buy",
            quantity: 1,
            filled_quantity: 0.25,
            order_type: "limit",
            limit_price: 58000,
            status: "open",
          },
          { symbol: "BTC/USDT", side: "sell", quantity: 1, order_type: "stop", stop_price: 55000, status: "new" },
          { symbol: "BTC/USDT", side: "sell", quantity: 1, order_type: "limit", limit_price: 70000, status: "filled" },
        ],
      }),
    ]);
    expect(lines).toEqual([
      { price: 58000, label: "BUY LMT 0.75", color: "var(--positive)" },
      { price: 55000, label: "SELL STP 1", color: "var(--negative)" },
    ]);
  });

  it("names the account when more than one account holds the symbol", () => {
    const lines = buildPositionLines(
      "AAPL",
      [
        group({ account_label: "ira", positions: [{ symbol: "AAPL", side: "buy", quantity: 1, entry_price: 100 }] }),
        group({
          credential_id: "c2",
          account_label: "taxable",
          positions: [{ symbol: "AAPL", side: "buy", quantity: 2, entry_price: 110 }],
        }),
      ],
      null,
    );
    expect(lines.map((l) => l.label)).toEqual(["LONG 1 · ira", "LONG 2 · taxable"]);
  });
});
