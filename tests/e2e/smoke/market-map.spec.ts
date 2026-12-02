import { expect, test } from "@playwright/test";
import process from "node:process";
import type { WebSocketRoute } from "@playwright/test";
import { seedBrowserShellLocalStorage, stubSidecar } from "./_fixtures/stub-sidecar";

test.use({ channel: process.env.SHOWME_E2E_BROWSER_CHANNEL, reducedMotion: "reduce" });
let exchangeSocket: WebSocketRoute | undefined;

const markets = [
  { code: "US", name: "United States", index: "SPX", has_equities: true },
  { code: "TR", name: "Türkiye", index: "BIST", has_equities: true },
  { code: "JP", name: "Japan", has_equities: false },
  { code: "CRYPTO", name: "Crypto", has_equities: true },
];
function fixture(view: string, market = "US") {
  const quote = { quote_type: "live", source: "browser_test_fixture", currency: "USD", as_of: "2026-11-13T15:00:00Z", change_pct_period: "1D", market_cap_currency: "USD" };
  const rows = view === "world" ? [
    { ...quote, id: "US", country: "US", symbol: "EUSA", name: "United States", change_pct: 0.84, last: 100, drilldown: "US" },
    { ...quote, id: "TR", country: "TR", symbol: "TUR", name: "Türkiye", change_pct: -1.4, last: 60, drilldown: "TR" },
    { ...quote, id: "CRYPTO", country: "CRYPTO", symbol: "CRYPTO", name: "Crypto basket", change_pct: 2.3, last: null, change_pct_period: "24h", drilldown: "CRYPTO" },
  ] : view === "crypto" ? [
    { ...quote, source: "coingecko", id: "bitcoin", symbol: "BTC", name: "Bitcoin", country: "CRYPTO", market_cap: 2e12, last: 1e5, change_pct: 2.3, change_pct_period: "24h" },
    { ...quote, source: "coingecko", id: "ethereum", symbol: "ETH", name: "Ethereum", country: "CRYPTO", market_cap: 4e11, last: 3000, change_pct: -1.2, change_pct_period: "24h" },
    { ...quote, id: "figure-heloc", symbol: "FIGR_HELOC", name: "Figure Heloc", country: "CRYPTO", source: "coingecko", market_cap: 2.6e10, last: 1.02, change_pct: -4.2, change_pct_period: "24h" },
  ] : Array.from({ length: 50 }, (_, i) => ({ ...quote, id: `stock-${i}`, symbol: market === "TR" ? `TR${i}.IS` : `STK${i}`, name: `Test company ${i}`, country: market,
    sector: ["Technology", "Financials", "Healthcare", "Industrials"][i % 4], market_cap: i === 49 ? null : 1e12 / (i + 1), last: 100 + i, change_pct: i === 0 ? -4.2 : i === 1 ? 4.4 : i % 3 === 0 ? -2.5 : i % 3 === 1 ? 1.3 : 0 }));
  return { code: "MAP", instrument: null, data: { status: "ok", view, market, rows, markets, coverage: { listed: rows.length, expected: rows.length, complete: true }, change_pct_period: view === "world" ? "mixed" : view === "crypto" ? "24h" : "1D" }, metadata: {}, sources: ["browser_test_fixture"], fetched_at: "2026-11-13T15:00:01Z", warnings: [], elapsed_ms: 1 };
}

test.beforeEach(async ({ page }) => {
  exchangeSocket = undefined;
  await page.routeWebSocket("**/ws/market-map", socket => { exchangeSocket = socket; });
  await seedBrowserShellLocalStorage(page);
  await stubSidecar(page);
  await page.route("**/api/fn/MAP*", route => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("view") === "history") {
      const coinId = url.searchParams.get("coin_id");
      const rawDays = url.searchParams.get("days") || "30";
      const days = rawDays === "max" ? "max" : Number(rawDays);
      const span = days === "max" ? 3650 : days;
      const points = coinId === "figure-heloc" ? Array.from({ length: 96 }, (_, i) => ({ time: 1794571200 - span * 86400 + i * span * 86400 / 96, value: 1.02 + Math.sin(i / 6) * 0.025 })) : [];
      return route.fulfill({ contentType: "application/json", body: JSON.stringify({ code: "MAP", data: { status: points.length ? "ok" : "provider_unavailable", view: "history", coin_id: coinId, currency: "USD", days, points, rows: [], period: `${days}D` }, sources: ["coingecko"], metadata: {}, warnings: [], fetched_at: "2026-11-13T15:00:01Z", elapsed_ms: 1 }) });
    }
    return route.fulfill({ contentType: "application/json", body: JSON.stringify(fixture(url.searchParams.get("view") || "world", url.searchParams.get("market") || "US")) });
  });
});

test("exchange ticks change tile percentages immediately while preserving areas and asset history", async ({ page }) => {
  await page.goto("/#/fn/MAP");
  await page.locator(".mm-views").getByRole("button", { name: "Crypto", exact: true }).click();
  const btc = page.locator('.mm-tile[aria-label^="Bitcoin (BTC)"]');
  await expect(btc).toBeVisible();
  await expect.poll(() => !!exchangeSocket).toBe(true);
  const before = await btc.boundingBox();
  const frame = (price: number, change: number, time: number) => JSON.stringify({ type: "tickers", mode: "poll", rows: [{ id: "bitcoin", pair: "BTCUSDT", price, change_pct: change, ts: time, source: "binance", currency: "USDT", period: "24h" }] });
  exchangeSocket!.send(frame(100001, 2.301, Date.now()));
  await expect(btc.locator(".mm-tile-pct")).toHaveText("+2.301%");
  await expect(btc).toHaveAttribute("data-live", "live");
  exchangeSocket!.send(frame(100002, 2.345, Date.now() + 1));
  await expect(btc.locator(".mm-tile-pct")).toHaveText("+2.345%");
  await expect(btc).toHaveClass(/flash-pos/);
  expect(await btc.boundingBox()).toEqual(before);
  await expect(page.getByTestId("map-live-status")).toContainText("1 price move");
  await expect(page.locator('.mm-tile[aria-label^="Figure Heloc"]')).toHaveAttribute("data-live", "snapshot");
  await btc.click();
  await expect(page.getByRole("dialog", { name: "BTC price chart" })).toBeVisible();
});

test("settings has readable vertical list navigation at desktop and narrow widths", async ({ page }) => {
  await page.goto("/#/preferences/appearance");
  const nav = page.getByRole("tablist", { name: "Preferences sections" });
  await expect(nav).toHaveAttribute("aria-orientation", "vertical");
  for (const width of [2547, 1280, 800]) {
    await page.setViewportSize({ width, height: 1000 });
    const boxes = await nav.getByRole("tab").evaluateAll(tabs => tabs.map(tab => {
      const rect = tab.getBoundingClientRect();
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, clipped: tab.scrollWidth > tab.clientWidth + 1 };
    }));
    // One tab per Preferences section (13 since the general/voice/llm/mcp/... sections landed).
    expect(boxes).toHaveLength(13);
    for (const [index, box] of boxes.entries()) {
      expect(box.height).toBeGreaterThanOrEqual(40);
      expect(box.height).toBeLessThan(65);
      expect(box.width).toBeGreaterThan(120);
      expect(box.clipped).toBe(false);
      if (index) { expect(box.y).toBeGreaterThan(boxes[index - 1].y + boxes[index - 1].height); expect(box.x).toBe(boxes[0].x); }
    }
  }
  await nav.getByRole("tab", { name: "Streams", exact: true }).click();
  await expect(nav.getByRole("tab", { name: "Streams", exact: true })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("tabpanel")).toHaveAttribute("id", "prefs-panel-streams");
  await page.keyboard.press("ArrowDown");
  await expect(nav.getByRole("tab", { name: "Voice", exact: true })).toBeFocused();
  await expect(nav.getByRole("tab", { name: "Voice", exact: true })).toHaveAttribute("aria-selected", "true");
});

test("unified map drills through countries and crypto, retains missing weights in a table, and supports keyboard navigation", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.goto("/#/fn/MAP");
  const pane = page.locator(".mm-shell");
  await expect(pane.locator(".mm-tile")).toHaveCount(3);
  await pane.locator('.mm-tile[aria-label^="US "]').click();
  await expect(pane.getByRole("combobox", { name: "Equity market" })).toHaveValue("US");
  await expect(pane.locator(".mm-tile")).toHaveCount(49);
  await expect(pane.getByRole("combobox", { name: "Tile size" })).toHaveValue("market_cap");
  await pane.locator(".mm-tile").first().focus();
  await page.keyboard.press("End");
  await expect(pane.locator(".mm-tile").last()).toBeFocused();
  await expect(pane.locator(".mm-quote")).toContainText("Instrument detail");
  await pane.getByRole("button", { name: "Table", exact: true }).click();
  await expect(pane.getByRole("table")).toContainText("STK49");
  await pane.getByRole("button", { name: "Treemap", exact: true }).click();
  await pane.getByRole("button", { name: "World", exact: true }).first().click();
  await expect(pane.locator(".mm-tile")).toHaveCount(3);
  await pane.locator('.mm-tile[aria-label^="CRYPTO "]').click();
  await expect(pane.locator(".mm-tile")).toHaveCount(3);
  await expect(pane).toContainText("Rolling 24h returns");
  await pane.getByRole("button", { name: "Expand map", exact: true }).click();
  await expect(pane).toHaveClass(/mm-shell--expanded/);
  await page.keyboard.press("Escape");
  await expect(pane).not.toHaveClass(/mm-shell--expanded/);
  expect(errors).toEqual([]);
});

test("FIGR_HELOC opens actual price history by CoinGecko ID, including ranges and modal Escape", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const requested: URL[] = [];
  page.on("request", request => { if (request.url().includes("view=history")) requested.push(new URL(request.url())); });
  await page.goto("/#/fn/MAP");
  const pane = page.locator(".mm-shell");
  await pane.locator(".mm-views").getByRole("button", { name: "Crypto", exact: true }).click();
  await pane.getByRole("button", { name: "Expand map", exact: true }).click();
  await pane.locator(".mm-canvas").getByRole("button", { name: /FIGR_HELOC/ }).click();
  const dialog = page.getByRole("dialog", { name: "FIGR_HELOC price chart" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("img", { name: /line chart for USD, 96 points/ })).toBeVisible();
  await expect(dialog.locator("canvas").first()).toBeVisible();
  expect(requested[0].searchParams.get("coin_id")).toBe("figure-heloc");
  expect(requested[0].searchParams.get("days")).toBe("30");
  await dialog.getByRole("button", { name: "7D", exact: true }).click();
  await expect.poll(() => requested.at(-1)?.searchParams.get("days")).toBe("7");
  await expect(dialog).toContainText("96 observations");
  for (const [label, days] of [["5Y", "1825"], ["Max", "max"]]) {
    await dialog.getByRole("button", { name: label, exact: true }).click();
    await expect.poll(() => requested.at(-1)?.searchParams.get("days")).toBe(days);
    await expect(dialog.getByRole("button", { name: label, exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(dialog.getByRole("img", { name: /line chart for USD, 96 points/ })).toBeVisible();
  }
  await expect(page.getByRole("button", { name: /refresh/i })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(pane).toHaveClass(/mm-shell--expanded/);
  await page.keyboard.press("Escape");
  await expect(pane).not.toHaveClass(/mm-shell--expanded/);
  expect(errors).toEqual([]);
});

test("visible MAP updates automatically without manual refresh controls", async ({ page }) => {
  await page.clock.install();
  let snapshots = 0;
  page.on("request", request => { if (/\/api\/fn\/MAP(?:\?|$)/.test(request.url()) && !request.url().includes("view=history")) snapshots++; });
  await page.goto("/#/fn/MAP");
  await expect(page.locator(".mm-tile")).toHaveCount(3);
  expect(snapshots).toBe(1);
  await expect(page.getByRole("button", { name: /refresh/i })).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Data source mode" })).toHaveCount(0);
  await page.clock.fastForward(61_000);
  await expect.poll(() => snapshots).toBe(2);
  await expect(page.locator(".mm-tile")).toHaveCount(3);
});

test("map controls stay in narrow panes and tile percentages remain legible", async ({ page }) => {
  await page.goto("/#/fn/MAP");
  const pane = page.locator(".mm-shell");
  await pane.getByRole("button", { name: "Equities", exact: true }).click();
  await expect(pane.locator(".mm-tile")).toHaveCount(49);
  for (const width of [1600, 1200, 960]) {
    await page.setViewportSize({ width, height: 1000 });
    await expect.poll(() => pane.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    const sizes = await pane.locator(".mm-tile-pct").evaluateAll(nodes => nodes.map(node => parseFloat(getComputedStyle(node).fontSize)));
    expect(sizes.every(size => size >= 10)).toBe(true);
    const groups = await pane.locator(".mm-group > button").all();
    for (const label of groups) {
      const fits = await label.evaluate(node => node.getBoundingClientRect().height <= node.parentElement!.getBoundingClientRect().height);
      expect(fits).toBe(true);
    }
  }
});

test("rendered heatmap text has AA contrast across all six terminal themes", async ({ page }) => {
  await page.goto("/#/fn/MAP");
  for (const preset of ["midnight", "iced", "papyrus", "matrix", "amber", "neon"]) {
    await page.evaluate(preset => {
      localStorage.setItem("showme.theme.defaultPapyrus.v1", "1");
      localStorage.setItem("showme.theme.v2", JSON.stringify({ preset, density: "compact" }));
    }, preset);
    await page.reload();
    await page.locator(".mm-views").getByRole("button", { name: "Equities", exact: true }).click();
    await expect(page.locator(".mm-tile")).toHaveCount(49);
    const contrast = await page.evaluate(() => {
      const canvas = document.createElement("canvas"); canvas.width = canvas.height = 1;
      const ctx = canvas.getContext("2d")!;
      const luminance = (color: string) => {
        ctx.fillStyle = color; ctx.fillRect(0, 0, 1, 1);
        return Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3).map(v => v / 255)
          .map(v => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
          .reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
      };
      return Math.min(...Array.from(document.querySelectorAll(".mm-tile")).map(node => {
        const style = getComputedStyle(node);
        const fg = luminance(style.color), bg = luminance(style.backgroundColor);
        return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
      }));
    });
    expect(contrast, preset).toBeGreaterThanOrEqual(4.5);
  }
});
