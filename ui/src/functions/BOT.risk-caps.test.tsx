import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { BOTPane } from "./BOT";
import { useBotStore, type BotRecord } from "@/lib/bot-store";
import { useStrategyStore } from "@/lib/strategy-store";
import { useExchangeStore } from "@/lib/exchange-store";

function localDay(now: Date = new Date()): string {
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

function draftWith(extra: Partial<BotRecord> = {}): Partial<BotRecord> {
  return {
    id: "b1",
    strategy_id: "s1",
    credential_id: "c1",
    exchange_id: "binance",
    symbol: "BTC/USDT",
    timeframe: "1h",
    tick_interval_seconds: 60,
    mode: "shadow",
    enabled: false,
    signal_log: [],
    last_processed_event: null,
    created_at: "",
    updated_at: "",
    ...extra,
  };
}

beforeEach(() => {
  useBotStore.setState({
    bots: [],
    draft: null,
    draftIsNew: false,
    dirty: false,
    loading: false,
    error: null,
  });
  useStrategyStore.setState({
    strategies: [
      {
        id: "s1",
        name: "RSI-rev",
        description: "",
        timeframe: "1h",
        created_at: "",
        updated_at: "",
      },
    ],
    draft: null,
    draftIsNew: false,
    dirty: false,
    loading: false,
    error: null,
    lastPreview: null,
  });
  useExchangeStore.setState({
    catalog: [],
    credentials: [
      {
        id: "c1",
        exchange_id: "binance",
        account_label: "main",
        permissions: ["read", "trade"],
        created_at: "",
      },
    ],
    selectedExchangeId: null,
    catalogLoading: false,
    credentialsLoading: false,
    error: null,
  });
});

describe("BOT pane risk caps", () => {
  it("shows stored caps in the inputs", () => {
    useBotStore.setState({
      draft: draftWith({ max_daily_loss: 250, max_order_value: 1000 }),
    });
    render(<BOTPane />);
    expect((screen.getByTestId("bot-max-daily-loss") as HTMLInputElement).value).toBe(
      "250",
    );
    expect((screen.getByTestId("bot-max-order-value") as HTMLInputElement).value).toBe(
      "1000",
    );
  });

  it("empty inputs mean no cap and commit null, which clears a stored cap", () => {
    useBotStore.setState({ draft: draftWith({ max_daily_loss: 250 }) });
    render(<BOTPane />);
    const input = screen.getByTestId("bot-max-daily-loss") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.blur(input);
    expect(useBotStore.getState().draft?.max_daily_loss).toBeNull();
    expect(screen.queryByTestId("bot-risk-cap-error")).toBeNull();
  });

  it("a positive value is committed to the draft on blur", () => {
    useBotStore.setState({ draft: draftWith() });
    render(<BOTPane />);
    const input = screen.getByTestId("bot-max-order-value") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "750" } });
    fireEvent.blur(input);
    expect(useBotStore.getState().draft?.max_order_value).toBe(750);
    expect(useBotStore.getState().dirty).toBe(true);
  });

  it("a non-positive or non-numeric cap is rejected and never written to the draft", () => {
    useBotStore.setState({ draft: draftWith({ max_daily_loss: 100 }) });
    render(<BOTPane />);
    const input = screen.getByTestId("bot-max-daily-loss") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "-5" } });
    fireEvent.blur(input);
    expect(screen.getByTestId("bot-risk-cap-error")).toBeInTheDocument();
    expect(useBotStore.getState().draft?.max_daily_loss).toBe(100);
  });

  it("says so when the daily loss cap tripped today and not on another day", () => {
    useBotStore.setState({
      draft: draftWith({ max_daily_loss: 100, risk_halt_date: localDay() }),
    });
    const { unmount } = render(<BOTPane />);
    expect(screen.getByTestId("bot-risk-halt")).toBeInTheDocument();
    unmount();

    useBotStore.setState({
      draft: draftWith({ max_daily_loss: 100, risk_halt_date: "2001-01-01" }),
    });
    render(<BOTPane />);
    expect(screen.queryByTestId("bot-risk-halt")).toBeNull();
  });
});
