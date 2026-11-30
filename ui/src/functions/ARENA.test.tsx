/**
 * ARENA pane: explicit empty and error states, gaps as em dashes, named blocked
 * agents, the setup guard, the configure call and the report request.
 *
 * useFunction and runFunction are mocked so each state is driven directly; the
 * chart is a stub because it draws on canvas.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ArenaPayload, ArenaLeaderRow } from "./arena-model";

const mocks = vi.hoisted(() => ({
  state: "ok" as "idle" | "loading" | "ok" | "error" | "refreshing",
  data: undefined as { data: unknown; sources?: string[] } | undefined,
  error: null as Error | null,
  refetch: vi.fn(),
  useFunctionCalls: [] as Array<{ code: string; params?: Record<string, unknown> }>,
  runFunction: vi.fn(),
}));

vi.mock("@/lib/useFunction", () => ({
  useFunction: (args: { code: string; params?: Record<string, unknown> }) => {
    mocks.useFunctionCalls.push(args);
    return {
      state: mocks.state,
      data: mocks.data,
      error: mocks.error,
      refetch: mocks.refetch,
    };
  },
}));

vi.mock("@/lib/functions", () => ({
  runFunction: (...args: unknown[]) => mocks.runFunction(...args),
}));

vi.mock("@/viz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/viz")>();
  const { createElement } = await import("react");
  return {
    ...actual,
    TimeSeriesChart: (props: { series: Array<{ id: string }> }) =>
      createElement(
        "div",
        { "data-testid": "arena-equity-chart" },
        `series:${props.series.length}`,
      ),
  };
});

import { ARENAPane } from "./ARENA";

function row(patch: Partial<ArenaLeaderRow>): ArenaLeaderRow {
  return {
    agent: "Alpha",
    provider: "anthropic",
    model: "claude-haiku-4-5",
    mode: "paper",
    status: "active",
    status_reason: null,
    rounds: 3,
    equity: 10_120.5,
    return_pct: 1.205,
    max_drawdown_pct: -0.4,
    sharpe: null,
    sharpe_n: 2,
    turnover: 0.8,
    win_rate_pct: null,
    win_n: 0,
    unrealised_pnl: 20.5,
    open_positions: 1,
    fees_paid: 4.2,
    funding_paid: 0.25,
    tokens: 1500,
    ...patch,
  };
}

function payload(patch: Partial<ArenaPayload> = {}): ArenaPayload {
  return {
    status: "ok",
    status_reason: null,
    action: "view",
    mode: "paper",
    live_trading: false,
    as_of: "2026-11-29T10:00:00+00:00",
    generated_at: "2026-11-29T10:01:00+00:00",
    rounds: 3,
    paused: false,
    leaderboard: [
      row({}),
      row({
        agent: "Beta",
        provider: "openai",
        model: "gpt-4o-mini",
        status: "blocked",
        status_reason: "OPENAI_API_KEY is not set",
        equity: null,
        return_pct: null,
      }),
    ],
    equity: [
      {
        agent: "Alpha",
        points: [
          { t: 1, v: 10000 },
          { t: 2, v: 10100 },
        ],
      },
    ],
    decisions: [],
    trades: [],
    skipped: ["Alpha: win rate needs at least one reducing or closing fill"],
    report: null,
    config: {
      agents: [
        { name: "Alpha", provider: "anthropic", model: "claude-haiku-4-5", prompt: "" },
        { name: "Beta", provider: "openai", model: "gpt-4o-mini", prompt: "" },
      ],
      symbols: ["BTC-USD", "ETH-USD"],
      starting_capital: 10000,
      fee_bps: 10,
      slippage_bps: 5,
      round_seconds: 900,
    },
    ...patch,
  } as ArenaPayload;
}

function setFn(state: typeof mocks.state, data?: unknown, sources: string[] = []) {
  mocks.state = state;
  mocks.data = data === undefined ? undefined : { data, sources };
}

beforeEach(() => {
  window.localStorage.clear();
  mocks.state = "ok";
  mocks.data = undefined;
  mocks.error = null;
  mocks.refetch = vi.fn();
  mocks.useFunctionCalls = [];
  mocks.runFunction = vi.fn().mockResolvedValue({ data: payload() });
});

afterEach(() => {
  cleanup();
});

describe("ARENA pane", () => {
  it("shows the paper-only pill and the leaderboard with gaps as dashes", () => {
    setFn("ok", payload(), ["Yahoo Finance hourly closes via showMe"]);
    render(<ARENAPane code="ARENA" />);
    expect(screen.getByText("Paper only")).toBeTruthy();
    // Live is named as unavailable with the reason; it is never offered as a control.
    const live = screen.getByTestId("arena-live-state");
    expect(live.textContent).toContain("Live unavailable");
    expect(live.getAttribute("title")).toContain("signed broker or exchange account");
    expect(screen.queryByRole("button", { name: /live/i })).toBeNull();
    const grid = screen.getByRole("table", { name: "Alpha Arena leaderboard" });
    const alphaRow = within(grid).getByText("Alpha").closest("tr") as HTMLElement;
    expect(within(alphaRow).getByText("10,120.50")).toBeTruthy();
    // Win rate has no fill yet, so it is a dash; Sharpe is hidden until its minimum, with the count.
    expect(within(alphaRow).getAllByText("—", { exact: false }).length).toBeGreaterThanOrEqual(1);
    expect(within(alphaRow).getByText("2 of 10 returns")).toBeTruthy();
  });

  it("names the missing key for a blocked agent and never shows it as zero", () => {
    setFn("ok", payload());
    render(<ARENAPane code="ARENA" />);
    expect(screen.getByText(/Blocked: Beta \(OPENAI_API_KEY is not set\)/)).toBeTruthy();
    const grid = screen.getByRole("table", { name: "Alpha Arena leaderboard" });
    const betaRow = within(grid).getByText("Beta").closest("tr") as HTMLElement;
    expect(within(betaRow).getAllByText("—").length).toBeGreaterThan(0);
  });

  it("defines every column on hover through its header title", () => {
    setFn("ok", payload());
    render(<ARENAPane code="ARENA" />);
    const sharpe = screen.getByText("Sharpe (n)");
    expect(sharpe.getAttribute("title")).toContain("10 round returns");
    expect(screen.getByText("Win % (n)").getAttribute("title")).toContain("Opening fills");
  });

  it("explains the empty state and opens the setup tab from it", () => {
    setFn(
      "ok",
      payload({
        status: "empty",
        status_reason: null,
        leaderboard: [],
        equity: [],
        config: undefined,
      }),
    );
    render(<ARENAPane code="ARENA" />);
    expect(screen.getByText("No competition yet")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Set up competition" }));
    expect(screen.getByLabelText("Agent 1 name")).toBeTruthy();
  });

  it("names unavailable market data for the last round without showing zeros", () => {
    setFn(
      "ok",
      payload({
        status: "provider_unavailable",
        status_reason: "No price bars returned",
        last_round: { status: "market_unavailable", reason: "BTC-USD: no bars returned" },
      }),
    );
    render(<ARENAPane code="ARENA" />);
    expect(
      screen.getByText(
        /Market data unavailable for the last round: BTC-USD: no bars returned/,
      ),
    ).toBeTruthy();
  });

  it("shows a loading skeleton and then the error message with retry", () => {
    setFn("loading");
    const { rerender } = render(<ARENAPane code="ARENA" />);
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByText("No competition yet")).toBeNull();
    mocks.state = "error";
    mocks.error = new Error("sidecar offline");
    rerender(<ARENAPane code="ARENA" />);
    expect(screen.getByText("sidecar offline")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(mocks.refetch).toHaveBeenCalled();
  });

  it("refuses an invalid setup before any call and reports the rule", () => {
    setFn("ok", payload());
    render(<ARENAPane code="ARENA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Setup" }));
    fireEvent.change(screen.getByLabelText("Round length in seconds"), {
      target: { value: "30" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Apply and start competition" }));
    expect(screen.getByRole("alert").textContent).toContain("60 to 3600 seconds");
    expect(mocks.runFunction).not.toHaveBeenCalled();
  });

  it("applies a valid setup with the configure action and the JSON config", async () => {
    setFn("ok", payload());
    render(<ARENAPane code="ARENA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Setup" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply and start competition" }));
    await Promise.resolve();
    expect(mocks.runFunction).toHaveBeenCalledTimes(1);
    const [code, opts] = mocks.runFunction.mock.calls[0] as [
      string,
      { params: { action: string; config: string } },
    ];
    expect(code).toBe("ARENA");
    expect(opts.params.action).toBe("configure");
    const sent = JSON.parse(opts.params.config);
    expect(sent.symbols).toEqual(["BTC-USD", "ETH-USD"]);
    expect(sent.agents).toHaveLength(2);
  });

  it("asks the report action only while the Report tab is open", () => {
    setFn("ok", payload());
    render(<ARENAPane code="ARENA" />);
    expect(mocks.useFunctionCalls.at(-1)?.params).toEqual({ action: "view" });
    fireEvent.click(screen.getByRole("tab", { name: "Report" }));
    expect(mocks.useFunctionCalls.at(-1)?.params).toEqual({ action: "report" });
  });

  it("disables the report downloads until the backend returns a report", () => {
    setFn("ok", payload());
    render(<ARENAPane code="ARENA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Report" }));
    expect(
      screen
        .getByRole("button", { name: "Download report (Markdown)" })
        .hasAttribute("disabled"),
    ).toBe(true);
    expect(
      screen
        .getByRole("button", { name: "Download bundle (JSON)" })
        .hasAttribute("disabled"),
    ).toBe(true);
  });

  it("shows the report preview when the backend returns one", () => {
    setFn(
      "ok",
      payload({
        report: {
          markdown: "# Alpha Arena evaluation report\n\nPaper trading only.",
          json: { schema: "showme.arena.report/1" },
        },
      }),
    );
    render(<ARENAPane code="ARENA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Report" }));
    expect(screen.getByLabelText("Report preview").textContent).toContain(
      "Paper trading only.",
    );
  });

  it("uses the chart kit for the equity tab with one series per agent", () => {
    setFn("ok", payload());
    render(<ARENAPane code="ARENA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Equity" }));
    expect(screen.getByTestId("arena-equity-chart").textContent).toBe("series:1");
  });

  it("never shows a refresh control", () => {
    setFn("ok", payload());
    render(<ARENAPane code="ARENA" />);
    expect(screen.queryByRole("button", { name: /refresh/i })).toBeNull();
  });

  it("says when a target had no price and was therefore not traded", () => {
    setFn(
      "ok",
      payload({
        decisions: [
          {
            t: 1_700_000_000_000,
            round: 1,
            agent: "Beta",
            status: "ok",
            reason: null,
            targets: { "ETH-USD": 0.5 },
            rationale: "Buy ether.",
            equity: 10000,
            unpriced_targets: ["ETH-USD"],
          },
        ],
      }),
    );
    render(<ARENAPane code="ARENA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Decisions & trades" }));
    expect(screen.getByText(/Not traded, no price this round: ETH-USD/)).toBeTruthy();
  });

  it("omits the not-traded note when every target was priced", () => {
    setFn(
      "ok",
      payload({
        decisions: [
          {
            t: 1_700_000_000_000,
            round: 1,
            agent: "Alpha",
            status: "ok",
            reason: null,
            targets: { "BTC-USD": 0.5 },
            rationale: "Buy bitcoin.",
            equity: 10000,
            unpriced_targets: [],
          },
        ],
      }),
    );
    render(<ARENAPane code="ARENA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Decisions & trades" }));
    expect(screen.queryByText(/Not traded/)).toBeNull();
  });

  it("shows the per-symbol action fields, stops and stop exits in the decisions", () => {
    setFn(
      "ok",
      payload({
        decisions: [
          {
            t: 1_700_000_000_000,
            round: 2,
            agent: "Alpha",
            status: "ok",
            reason: null,
            targets: { "BTC-USD": 0.4, "ETH-USD": -0.2 },
            rationale: "Long bitcoin, short ether.",
            equity: 10000,
            actions: {
              "BTC-USD": { action: "buy", size: 0.4, stop: 60000 },
              "ETH-USD": { action: "sell", size: 0.2, stop: null },
              "SOL-USD": { action: "hold", size: null, stop: null },
            },
            stops: { "BTC-USD": 60000 },
            stop_exits: [{ symbol: "ETH-USD", fill_price: 3100, fee: 0.5 }],
          },
        ],
      }),
    );
    render(<ARENAPane code="ARENA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Decisions & trades" }));
    expect(screen.getByText(/BTC-USD buy 0\.40 stop 60,000\.00, ETH-USD sell 0\.20, SOL-USD hold/)).toBeTruthy();
    expect(screen.getByText(/Stops set: BTC-USD at 60,000\.00/)).toBeTruthy();
    expect(screen.getByText(/Stop exit: ETH-USD at 3,100\.00/)).toBeTruthy();
  });

  it("labels trades as stop exits or rebalances and dashes the rows without a reason", () => {
    setFn(
      "ok",
      payload({
        trades: [
          {
            t: 1_700_000_000_000,
            round: 2,
            agent: "Alpha",
            symbol: "BTC-USD",
            side: "sell",
            quantity: 0.1,
            reference_price: 60010,
            fill_price: 60000,
            notional: 6000,
            fee: 0.6,
            realised_pnl_net: -2,
            reason: "stop",
          },
          {
            t: 1_699_999_000_000,
            round: 1,
            agent: "Alpha",
            symbol: "BTC-USD",
            side: "buy",
            quantity: 0.1,
            reference_price: 60000,
            fill_price: 60005,
            notional: 6000,
            fee: 0.6,
            realised_pnl_net: null,
            reason: "rebalance",
          },
        ],
      }),
    );
    render(<ARENAPane code="ARENA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Decisions & trades" }));
    fireEvent.click(screen.getByRole("radio", { name: /Trades \(2\)/ }));
    expect(screen.getByText("Stop exit")).toBeTruthy();
    expect(screen.getByText("Rebalance")).toBeTruthy();
  });

  it("shows the funding line and the gap count on the board without charging unread intervals", () => {
    setFn(
      "ok",
      payload({
        funding: {
          source: "Binance USDT perpetual funding history (public, keyless)",
          last_round: { status: "gap", reason: "funding endpoint returned HTTP 500", missing: { "BTC-USD": "x" } },
          gaps: [{ from_ms: 1, to_ms: 2, reasons: { "BTC-USD": "x" } }],
          gap_count: 1,
        },
      }),
    );
    render(<ARENAPane code="ARENA" />);
    expect(
      screen.getByText(/Funding history unavailable this round; that interval is not charged/),
    ).toBeTruthy();
    expect(screen.getByText(/1 interval not charged/)).toBeTruthy();
  });

  it("shows a Funding column whose unknown value is a dash, not zero", () => {
    setFn(
      "ok",
      payload({
        leaderboard: [row({ funding_paid: null }), row({ agent: "Beta", provider: "openai", model: "gpt-4o-mini", funding_paid: 1.5 })],
      }),
    );
    render(<ARENAPane code="ARENA" />);
    const grid = screen.getByRole("table", { name: "Alpha Arena leaderboard" });
    expect(within(grid).getByRole("columnheader", { name: /Funding/ })).toBeTruthy();
    expect(within(grid).getByText("1.5000")).toBeTruthy();
    expect(within(grid).getAllByText("—").length).toBeGreaterThan(0);
  });
});

describe("ARENA leaderboard trend column", () => {
  it("draws a per-agent equity sparkline from that agent's own rounds", () => {
    setFn(
      "ok",
      payload({
        equity: [
          {
            agent: "Alpha",
            points: [
              { t: 1, v: 10000 },
              { t: 2, v: 10100 },
              { t: 3, v: 10050 },
            ],
          },
        ],
      }),
    );
    render(<ARENAPane code="ARENA" />);
    const grid = screen.getByRole("table", { name: "Alpha Arena leaderboard" });
    expect(screen.getByText("Trend").getAttribute("title")).toContain("fewer than two rounds");
    const alphaRow = within(grid).getByText("Alpha").closest("tr") as HTMLElement;
    expect(within(alphaRow).getByRole("img", { name: "Alpha equity over 3 rounds" })).toBeTruthy();
  });

  it("renders a dash, not a flat line or zero, when an agent has no equity series", () => {
    setFn("ok", payload({ equity: [] }));
    render(<ARENAPane code="ARENA" />);
    const grid = screen.getByRole("table", { name: "Alpha Arena leaderboard" });
    const alphaRow = within(grid).getByText("Alpha").closest("tr") as HTMLElement;
    expect(within(alphaRow).queryByRole("img", { name: /equity over/ })).toBeNull();
    expect(within(alphaRow).getByLabelText("Alpha trend: not enough rounds").textContent).toBe("—");
  });

  it("treats a single round as too few for a trend", () => {
    setFn(
      "ok",
      payload({ equity: [{ agent: "Alpha", points: [{ t: 1, v: 10000 }] }] }),
    );
    render(<ARENAPane code="ARENA" />);
    expect(screen.queryByRole("img", { name: /Alpha equity over/ })).toBeNull();
  });

  it("skips non-finite rounds rather than drawing them as zero", () => {
    setFn(
      "ok",
      payload({
        equity: [
          {
            agent: "Alpha",
            points: [
              { t: 1, v: 10000 },
              { t: 2, v: Number.NaN },
              { t: 3, v: 10200 },
            ],
          },
        ],
      }),
    );
    render(<ARENAPane code="ARENA" />);
    expect(screen.getByRole("img", { name: "Alpha equity over 2 rounds" })).toBeTruthy();
  });
});

describe("ARENA last round, audit and trend gaps", () => {
  const sha = "f00dfacecafe".padEnd(64, "1");

  function lastRoundPayload(): ArenaPayload {
    return payload({
      rounds: 3,
      last_round: {
        status: "ok",
        round: 3,
        as_of: "2026-11-29T10:00:00+00:00",
        priced_symbols: ["BTC-USD", "ETH-USD"],
        unpriced_symbols: ["SOL-USD"],
        stop_exits: { Alpha: [{ symbol: "BTC-USD", fill_price: 58100 }] },
        funding: {
          status: "gap",
          reason: "Binance funding history did not answer",
          missing: { "BTC-USD": "timeout" },
        },
      },
      last_round_agents: [
        {
          t: 1,
          round: 3,
          agent: "Alpha",
          status: "ok",
          reason: null,
          targets: { "BTC-USD": 0.5 },
          rationale: "trend",
          equity: 10120,
          actions: { "BTC-USD": { action: "buy", size: 0.5, stop: 57000 } },
          stops: { "BTC-USD": 57000 },
          stop_exits: [{ symbol: "BTC-USD", fill_price: 58100 }],
          input_tokens: 1200,
          output_tokens: 80,
          prompt_sha256: sha,
          prompt_chars: 4321,
        },
      ],
      funding: {
        source: "Binance USDT perpetual funding history",
        last_round: {
          status: "gap",
          reason: "funding history unavailable",
          missing: { "BTC-USD": "timeout" },
        },
        gaps: [],
        gap_count: 1,
      },
    });
  }

  it("shows the last round's actions, stops, stop exits, funding and model call", () => {
    setFn("ok", lastRoundPayload());
    render(<ARENAPane code="ARENA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Decisions & trades" }));
    fireEvent.click(screen.getByText("Last round"));
    const grid = screen.getByRole("table", { name: "Last round agent actions" });
    expect(within(grid).getByText("BTC-USD buy 0.50 stop 57,000.00")).toBeTruthy();
    expect(within(grid).getByText("BTC-USD at 57,000.00")).toBeTruthy();
    expect(within(grid).getByText("1,200 in / 80 out tokens")).toBeTruthy();
    expect(within(grid).getByText("prompt sha256 f00dfacecafe, 4,321 chars")).toBeTruthy();
    const exits = screen.getByRole("list", { name: "Stop exits in the last round" });
    expect(within(exits).getByText("Alpha: BTC-USD at 58,100.00")).toBeTruthy();
    expect(screen.getByText(/no price this round: SOL-USD/)).toBeTruthy();
    expect(screen.getByRole("note").textContent).toContain("Funding history unavailable this round");
  });

  it("says plainly when no stop was reached in the last round", () => {
    setFn(
      "ok",
      payload({
        rounds: 1,
        last_round: { status: "ok", round: 1, as_of: null, priced_symbols: ["BTC-USD"] },
        last_round_agents: [
          {
            t: 1,
            round: 1,
            agent: "Alpha",
            status: "invalid",
            reason: "targets must sum to one",
            targets: {},
            rationale: "",
            equity: null,
          },
        ],
      }),
    );
    render(<ARENAPane code="ARENA" />);
    fireEvent.click(screen.getByRole("tab", { name: "Decisions & trades" }));
    fireEvent.click(screen.getByText("Last round"));
    expect(screen.getByText("No protective stop was reached in the last round.")).toBeTruthy();
    const grid = screen.getByRole("table", { name: "Last round agent actions" });
    expect(within(grid).getByText("targets must sum to one")).toBeTruthy();
  });

  it("draws a break in the trend where a stretch of rounds is missing", () => {
    const minute = 60_000;
    setFn(
      "ok",
      payload({
        round_seconds: 900,
        equity: [
          {
            agent: "Alpha",
            points: [
              { t: 0, v: 10000 },
              { t: 15 * minute, v: 10100 },
              { t: 90 * minute, v: 10300 },
              { t: 105 * minute, v: 10250 },
            ],
          },
        ],
      }),
    );
    render(<ARENAPane code="ARENA" />);
    const svg = screen.getByRole("img", { name: "Alpha equity over 4 rounds" });
    const linePath = svg.querySelectorAll("path")[1].getAttribute("d") ?? "";
    expect((linePath.match(/M/g) ?? []).length).toBe(2);
  });

  it("hides Sharpe until the minimum number of returns, and shows the count", () => {
    setFn("ok", payload());
    render(<ARENAPane code="ARENA" />);
    // Both agents in the default fixture have two returns, so the label appears on both rows.
    expect(screen.getAllByText("2 of 10 returns").length).toBe(2);
  });
});
