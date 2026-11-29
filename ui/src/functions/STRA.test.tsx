import { render, screen, fireEvent } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { STRAPane } from "./STRA";
import { useStrategyStore } from "@/lib/strategy-store";
import { useIndicatorStore } from "@/lib/indicator-store";

beforeEach(() => {
  useStrategyStore.setState({
    strategies: [], draft: null, draftIsNew: false, dirty: false,
    loading: false, error: null, lastPreview: null,
  });
  useIndicatorStore.setState({
    entries: [
      { id: "rsi", display_name: "RSI", family: "momentum", short_description: "",
        long_description: "", formula: "", parameters: [], confidence: 9,
        confidence_rationale: "", suggested_strategy: {}, references: [] },
    ],
    loading: false, error: null, selectedId: null,
  });
});

describe("STRA pane", () => {
  it("shows empty-state copy when no draft", () => {
    render(<STRAPane />);
    // "Yeni strateji" appears in BOTH the left-pane button and the
    // right-pane empty-state copy (<strong> inside the helper text).
    expect(screen.getAllByText(/new strategy/i).length).toBeGreaterThanOrEqual(2);
  });

  it("Yeni strateji opens a blank draft", () => {
    render(<STRAPane />);
    fireEvent.click(screen.getByRole("button", { name: /^\+ new strategy$/i }));
    expect(useStrategyStore.getState().draft).not.toBeNull();
    expect(screen.getByLabelText(/^name$/i)).toBeInTheDocument();
  });

  it("setting name marks dirty + reflects in title", () => {
    render(<STRAPane />);
    fireEvent.click(screen.getByRole("button", { name: /^\+ new strategy$/i }));
    fireEvent.change(screen.getByLabelText(/^name$/i), { target: { value: "MyStrat" } });
    expect(useStrategyStore.getState().dirty).toBe(true);
    expect(screen.getByText(/MyStrat/)).toBeInTheDocument();
  });

  it("Add indicator appends an entry", () => {
    render(<STRAPane />);
    fireEvent.click(screen.getByRole("button", { name: /^\+ new strategy$/i }));
    fireEvent.click(screen.getByRole("button", { name: /add indicator/i }));
    expect((useStrategyStore.getState().draft?.indicators ?? []).length).toBe(1);
  });

  it("Add rule in entry rules appends a rule", () => {
    render(<STRAPane />);
    fireEvent.click(screen.getByRole("button", { name: /^\+ new strategy$/i }));
    const allAddRuleButtons = screen.getAllByRole("button", { name: /add rule/i });
    fireEvent.click(allAddRuleButtons[0]);
    expect((useStrategyStore.getState().draft?.entry_rules ?? []).length).toBe(1);
  });

  it("rule operand placeholder is English (i18n regression)", () => {
    render(<STRAPane />);
    fireEvent.click(screen.getByRole("button", { name: /^\+ new strategy$/i }));
    // A blank draft has no rules yet — add one so the operand input exists.
    fireEvent.click(screen.getAllByRole("button", { name: /add rule/i })[0]);
    expect(
      screen.getByPlaceholderText("literal:30 or alias"),
    ).toBeInTheDocument();
  });

  it("renders saved strategy in left list", () => {
    useStrategyStore.setState({
      strategies: [{ id: "abc", name: "Existing", description: "", timeframe: "1h",
                     created_at: "", updated_at: "" }],
    });
    render(<STRAPane />);
    expect(screen.getByText("Existing")).toBeInTheDocument();
  });
});

describe("STRA signal modes and entry filter (quant01)", () => {
  it("changes nothing until Apply template is clicked, then fills the draft from the template", () => {
    render(<STRAPane />);
    fireEvent.click(screen.getByRole("button", { name: /^\+ new strategy$/i }));
    expect(screen.getByTestId("stra-signal-apply")).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Signal mode"), { target: { value: "crossover" } });
    expect(useStrategyStore.getState().draft?.entry_rules ?? []).toHaveLength(0);
    expect(screen.getByTestId("stra-signal-apply")).toBeEnabled();
    fireEvent.click(screen.getByTestId("stra-signal-apply"));
    const draft = useStrategyStore.getState().draft;
    expect(draft?.indicators?.map((i) => i.alias)).toEqual(["fast_ma", "slow_ma"]);
    expect(draft?.entry_rules?.[0]).toMatchObject({
      kind: "crosses_above", left: "fast_ma", right: "slow_ma",
    });
    expect(draft?.exit_rules?.[0]).toMatchObject({ kind: "crosses_below" });
  });

  it("the label template reads one label indicator and maps +1 to entry, -1 to exit", () => {
    render(<STRAPane />);
    fireEvent.click(screen.getByRole("button", { name: /^\+ new strategy$/i }));
    fireEvent.change(screen.getByLabelText("Signal mode"), { target: { value: "label_mean_reversion" } });
    fireEvent.click(screen.getByTestId("stra-signal-apply"));
    const draft = useStrategyStore.getState().draft;
    expect(draft?.indicators).toEqual([
      { alias: "lbl", id: "label_mean_reversion", params: { window: 20, k_sigma: 2 } },
    ]);
    expect(draft?.entry_rules?.[0]).toMatchObject({ kind: "greater_than", left: "lbl", right: "literal:0.5" });
    expect(draft?.exit_rules?.[0]).toMatchObject({ kind: "less_than", left: "lbl", right: "literal:-0.5" });
  });

  it("the mean-reversion template uses the Bollinger bands", () => {
    render(<STRAPane />);
    fireEvent.click(screen.getByRole("button", { name: /^\+ new strategy$/i }));
    fireEvent.change(screen.getByLabelText("Signal mode"), { target: { value: "mean_reversion" } });
    fireEvent.click(screen.getByTestId("stra-signal-apply"));
    const draft = useStrategyStore.getState().draft;
    expect(draft?.indicators?.map((i) => i.id)).toEqual([
      "bollinger_upper", "bollinger_lower", "bollinger_bands",
    ]);
    expect(draft?.entry_rules?.[0]).toMatchObject({ kind: "less_than", right: "bb_lower" });
  });

  it("the entry filter is disabled until an entry rule exists, then gates every entry rule", () => {
    render(<STRAPane />);
    fireEvent.click(screen.getByRole("button", { name: /^\+ new strategy$/i }));
    expect(screen.getByLabelText("Entry filter indicator")).toBeDisabled();
    const addRule = screen.getAllByRole("button", { name: /add rule/i })[0];
    fireEvent.click(addRule);
    fireEvent.click(addRule);
    fireEvent.change(screen.getByLabelText("Entry filter indicator"), { target: { value: "close" } });
    let rules = useStrategyStore.getState().draft?.entry_rules ?? [];
    expect(rules).toHaveLength(2);
    expect(rules.every((r) => r.filter?.operand === "close")).toBe(true);
    expect(rules[0].filter).toMatchObject({ kind: "greater_than", threshold: 0 });

    fireEvent.change(screen.getByLabelText("Entry filter operator"), { target: { value: "less_than" } });
    fireEvent.change(screen.getByLabelText("Entry filter threshold"), { target: { value: "25" } });
    rules = useStrategyStore.getState().draft?.entry_rules ?? [];
    expect(rules.every((r) => r.filter?.kind === "less_than" && r.filter?.threshold === 25)).toBe(true);

    fireEvent.change(screen.getByLabelText("Entry filter indicator"), { target: { value: "" } });
    rules = useStrategyStore.getState().draft?.entry_rules ?? [];
    expect(rules.every((r) => !r.filter)).toBe(true);
  });

  it("the filter threshold accepts negative and decimal values and commits only finite numbers", () => {
    render(<STRAPane />);
    fireEvent.click(screen.getByRole("button", { name: /^\+ new strategy$/i }));
    fireEvent.click(screen.getAllByRole("button", { name: /add rule/i })[0]);
    fireEvent.change(screen.getByLabelText("Entry filter indicator"), { target: { value: "close" } });
    const box = screen.getByLabelText("Entry filter threshold") as HTMLInputElement;
    fireEvent.change(box, { target: { value: "-1.5" } });
    let rules = useStrategyStore.getState().draft?.entry_rules ?? [];
    expect(rules[0].filter?.threshold).toBe(-1.5);
    expect(box.value).toBe("-1.5");
    fireEvent.change(box, { target: { value: "" } });
    rules = useStrategyStore.getState().draft?.entry_rules ?? [];
    expect(rules[0].filter?.threshold).toBe(-1.5);
  });
});
