/**
 * PERF currency labels: bot P&L and simulated equity are in the symbol's quote currency
 * ("BTC/USDT" gives USDT). A bare ticker names no currency, so its amounts are plain numbers:
 * never dollars, never converted.
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PERFPane } from "./PERF";
import {
  usePerformanceStore,
  type BotPerformanceDetail,
  type LeaderboardEntry,
  type PerformanceMetrics,
} from "@/lib/performance-store";
import { useBotsSupervisionStore } from "@/lib/bots-supervision-store";

const entry = (over: Partial<LeaderboardEntry>): LeaderboardEntry => ({
  bot_id: "b",
  symbol: "X",
  strategy_id: "s",
  mode: "shadow",
  enabled: true,
  total_pnl: 0,
  win_rate: 0,
  trade_count: 0,
  avg_pnl: 0,
  max_drawdown: 0,
  ...over,
});

const metrics = (over: Partial<PerformanceMetrics> = {}): PerformanceMetrics => ({
  total_pnl: 50,
  win_rate: 0.6,
  trade_count: 30,
  avg_pnl: 1.7,
  max_drawdown: 8,
  net_pnl: 48,
  t_stat_per_trade: 1.42,
  sortino_t_stat_per_trade: 2.1,
  profit_factor: 1.8,
  expectancy: 1.5,
  max_consecutive_losses: 3,
  ...over,
});

const detail = (symbol: string): BotPerformanceDetail => ({
  bot_id: "a",
  symbol,
  strategy_id: "s",
  metrics: metrics(),
  trades: [],
  equity_curve: [
    { t: "start", equity: 10000 },
    { t: "2026-05-22T11:00:00Z", equity: 10050 },
  ],
  starting_equity: 10000,
  equity_source: "broker",
});

beforeEach(() => {
  usePerformanceStore.setState({
    leaderboard: [],
    selected: null,
    loading: false,
    error: null,
    generatedAt: null,
    loadLeaderboard: vi.fn(async () => {}),
    loadBot: vi.fn(async () => {}),
  } as never);
  useBotsSupervisionStore.setState({
    stats: { total: 0, enabled: 0, live: 0, signals_today: 0 },
    bots: [],
    feed: [],
    generatedAt: null,
    loading: false,
    error: null,
    loadAll: vi.fn(async () => {}),
  } as never);
});

afterEach(() => {
  cleanup();
});

describe("PERF leaderboard: P&L in the quote currency", () => {
  it("labels a BASE/QUOTE bot's P&L with its quote currency", () => {
    usePerformanceStore.setState({
      leaderboard: [entry({ bot_id: "btc", symbol: "BTC/USDT", total_pnl: 50 })],
    } as never);
    render(<PERFPane />);
    expect(screen.getAllByText(/\+50 USDT/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/\$/)).toBeNull();
  });

  it("shows a bare ticker's P&L as a plain number, never dollars", () => {
    usePerformanceStore.setState({
      leaderboard: [entry({ bot_id: "aapl", symbol: "AAPL", total_pnl: 50 })],
    } as never);
    render(<PERFPane />);
    expect(screen.getAllByText("+50").length).toBeGreaterThan(0);
    expect(screen.queryByText(/USDT|\$/)).toBeNull();
  });
});

describe("PERF detail: simulated equity in the quote currency", () => {
  it("names the quote currency of the simulated starting equity", () => {
    usePerformanceStore.setState({ selected: detail("BTC/USDT") } as never);
    const { container } = render(<PERFPane />);
    expect(container.textContent ?? "").toMatch(/10,000 USDT start/);
    expect(container.textContent ?? "").not.toMatch(/\$/);
  });

  it("shows no currency symbol for a symbol that names no quote currency", () => {
    usePerformanceStore.setState({ selected: detail("AAPL") } as never);
    const { container } = render(<PERFPane />);
    const text = container.textContent ?? "";
    expect(text).toMatch(/10,000 start/);
    expect(text).not.toMatch(/USDT|\$/);
  });
});
