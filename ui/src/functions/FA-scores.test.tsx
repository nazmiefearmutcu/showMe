/**
 * FA scores — Altman, Piotroski, Beneish and DuPont panels.
 * Each score must name its missing inputs; an unknown Piotroski test is shown
 * as unknown and is not counted as a fail.
 */
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { DuPontPanel, FAScores } from "./FA-scores";
import type { FAAltman, FABeneish, FADupont, FAPiotroski } from "./fa-model";

const altmanOk: FAAltman = {
  status: "ok",
  model: "manufacturing",
  model_name: "Altman Z (1968, manufacturing)",
  model_reason: "Sector 'Industrials' is scored with the manufacturing Z model.",
  score: 3.1,
  zone: "safe",
  zone_thresholds: { safe: 2.99, distress: 1.81 },
  components: [
    {
      key: "x1",
      label: "Working capital / total assets",
      ratio: 0.1,
      weight: 1.2,
      contribution: 0.12,
    },
  ],
  inputs_used: ["revenue", "total_assets"],
  reference_emerging: { status: "ok", score: 6.6, zone: "safe" },
};

const piotroskiOk: FAPiotroski = {
  status: "ok",
  score: 8,
  evaluated: 8,
  unknown: 1,
  max_score: 9,
  tests: [
    {
      key: "roa_positive",
      label: "Return on assets is positive",
      group: "profitability",
      result: "pass",
      current: 0.1,
      prior: null,
      inputs: [],
    },
    {
      key: "no_new_shares",
      label: "No new shares issued",
      group: "efficiency",
      result: "unknown",
      current: null,
      prior: null,
      inputs: [],
      note: "Share-count history is not in the statement source.",
    },
    {
      key: "leverage_down",
      label: "Long-term debt / assets fell",
      group: "leverage",
      result: "fail",
      current: 0.2,
      prior: 0.1,
      inputs: [],
    },
  ],
};

const beneishUnavailable: FABeneish = {
  status: "unavailable",
  m_score: null,
  threshold: -1.78,
  indices: [
    {
      key: "sgai",
      label: "SG&A index",
      value: null,
      inputs: ["sga", "revenue"],
      note: "SG&A growing faster than sales.",
      status: "unavailable",
    },
  ],
  missing_inputs: ["sga"],
  unavailable_indices: ["sgai"],
  reason: "The M-score needs all eight indices; it is not computed from defaults.",
};

const dupont: FADupont = {
  three_step: {
    net_margin: 0.1,
    asset_turnover: 1.2,
    equity_multiplier: 2,
    roe: 0.24,
    missing_inputs: [],
  },
  five_step: {
    tax_burden: 0.8,
    interest_burden: 0.9,
    ebit_margin: 0.12,
    asset_turnover: 1.2,
    equity_multiplier: 2,
    roe: null,
    missing_inputs: ["interest_expense"],
  },
  reported_roe: 0.24,
  reconciles: true,
};

afterEach(() => {
  cleanup();
});

describe("FA scores", () => {
  it("shows the Altman score, zone and the emerging-market reference", () => {
    render(<FAScores scores={{ altman: altmanOk }} />);
    const card = screen.getByText("Altman Z-score").closest(".ds-card") as HTMLElement;
    expect(within(card).getByText("3.10")).toBeInTheDocument();
    expect(within(card).getByText("safe zone")).toBeInTheDocument();
    expect(within(card).getByTestId("fa-altman-emerging")).toHaveTextContent("6.60");
  });

  it("names the missing inputs when Altman is unavailable", () => {
    render(
      <FAScores
        scores={{
          altman: {
            status: "unavailable",
            missing_inputs: ["market_value_equity"],
            reason: "Altman Z needs every input listed.",
          },
        }}
      />,
    );
    expect(screen.getByText(/Missing inputs: Market value of equity/)).toBeInTheDocument();
  });

  it("shows Piotroski as a count of evaluated tests with unknowns not counted", () => {
    render(<FAScores scores={{ piotroski: piotroskiOk }} />);
    // The headline is out of the tests evaluated (8), not the nine-point scale:
    // an unknown test can never pass, so "8 / 9" would overstate the evidence.
    expect(screen.getByText("8 / 8")).toBeInTheDocument();
    expect(screen.queryByText("8 / 9")).not.toBeInTheDocument();
    expect(screen.getByText(/1 unknown and not counted/)).toBeInTheDocument();
    expect(screen.getByText("unknown")).toBeInTheDocument();
    expect(screen.getByText("fail")).toBeInTheDocument();
  });

  it("names the Beneish indices that blocked the M-score", () => {
    render(<FAScores scores={{ beneish: beneishUnavailable }} />);
    expect(screen.getByText(/Missing inputs: SG&A/)).toBeInTheDocument();
    expect(screen.getByText(/needs all eight indices/)).toBeInTheDocument();
  });

  it("renders an empty state when a score was not returned at all", () => {
    render(<FAScores scores={undefined} />);
    expect(screen.getByText("Altman Z not returned")).toBeInTheDocument();
    expect(screen.getByText("F-score not returned")).toBeInTheDocument();
    expect(screen.getByText("M-score not returned")).toBeInTheDocument();
  });
});

describe("DuPont panel", () => {
  it("shows both decompositions and the check against net income / equity", () => {
    render(<DuPontPanel dupont={dupont} />);
    expect(screen.getByText("matches net income / equity")).toBeInTheDocument();
    expect(screen.getByText(/ROE from net income \/ total equity: 24\.0%/)).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Three-step DuPont" })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Five-step DuPont" })).toBeInTheDocument();
    expect(screen.getByText(/Five-step missing: Interest expense/)).toBeInTheDocument();
  });

  it("flags a mismatch rather than hiding it", () => {
    render(<DuPontPanel dupont={{ ...dupont, reconciles: false }} />);
    expect(screen.getByText("does not match net income / equity")).toBeInTheDocument();
  });

  it("shows an empty state without statement inputs", () => {
    render(<DuPontPanel dupont={null} />);
    expect(screen.getByText("DuPont not returned")).toBeInTheDocument();
  });
});
