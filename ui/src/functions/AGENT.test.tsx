/**
 * AGENT — Symbol Agent pane. Render-level tests for the honesty-first upgrade.
 *
 * The ranking engine is a DETERMINISTIC heuristic. The default mode scores
 * candidates with TRANSPARENT SYNTHETIC `agent_fast_probe` payloads; an opt-in
 * live mode runs real functions. These tests pin the UI behaviour that makes
 * that honest and usable, with the agent client + router mocked so the suite is
 * deterministic and never touches the sidecar.
 *
 * Covers:
 *   - renders with default candidates + a styled, labelled Run button
 *   - Run button: disabled when no candidates; aria-busy while loading
 *   - static methodology disclosure renders before any run (agent-methodology)
 *   - method/methodology surfaced after a (mocked) run
 *   - the "confidence" column is relabelled to honest "signal density" wording
 *   - toggling live mode threads execute_functions:true into runBestSymbolAgent
 *   - a ranked symbol is a button that navigates to DES
 *   - error renders in a role="status" live region
 *   - both DataGrids receive ariaLabel; Skeleton shows while loading
 */
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENTPane } from "./AGENT";
import * as agent from "@/lib/agent";
import * as router from "@/lib/router";
import type {
  AgentCandidateResult,
  AgentEvidenceModes,
  AgentFunctionEvidence,
  BestSymbolAgentResult,
} from "@/lib/agent";

function makeEvidence(
  overrides: Partial<AgentFunctionEvidence> = {},
): AgentFunctionEvidence {
  return {
    code: "RSI",
    category: "momentum",
    status: "pass",
    reason: "ok",
    score: 1.23,
    confidence: 0.71,
    signal_count: 3,
    fallback: false,
    elapsed_ms: 12,
    signals: [{ path: "rsi.value", value: 71, score: 0.5 }],
    ...overrides,
  };
}

function makeCandidate(
  overrides: Partial<AgentCandidateResult> = {},
): AgentCandidateResult {
  return {
    symbol: "BTCUSDT",
    asset_class: "CRYPTO",
    score: 1.23,
    pass: 4,
    fail: 1,
    fallback: 0,
    signal_functions: 3,
    function_count: 5,
    top_evidence: [makeEvidence()],
    ...overrides,
  };
}

function makeResult(
  overrides: Partial<BestSymbolAgentResult> = {},
): BestSymbolAgentResult {
  const best = overrides.best ?? makeCandidate();
  return {
    best,
    ranked: overrides.ranked ?? [best],
    function_count: 5,
    catalog_count: 42,
    excluded_functions: [],
    candidate_count: 8,
    started_at: "2026-06-08T00:00:00Z",
    completed_at: "2026-06-08T00:00:01Z",
    elapsed_ms: 1234,
    method: "all_function_symbol_agent_v3_fast_probe",
    methodology:
      "Ranks candidate symbols by aggregating scored evidence rows. Nonblocking mode uses transparent agent_fast_probe payloads.",
    ...overrides,
  };
}

beforeEach(() => {
  vi.spyOn(router, "navigate").mockImplementation(() => undefined);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("AGENT pane — render + Run button", () => {
  it("renders with default candidates and a styled, labelled Run button", () => {
    vi.spyOn(agent, "runBestSymbolAgent").mockResolvedValue(makeResult());
    const { container } = render(<AGENTPane code="AGENT" />);
    const runBtn = screen.getByRole("button", { name: /run ranking/i });
    expect(runBtn).toBeInTheDocument();
    // D1: the btn classes are on the BUTTON itself now (was on the wrapper).
    expect(runBtn).toHaveClass("btn", "btn--accent");
    // Default candidates are present in the textarea.
    const ta = container.querySelector(
      "#agent-candidates",
    ) as HTMLTextAreaElement;
    expect(ta).not.toBeNull();
    expect(ta.value).toMatch(/BTCUSDT/);
  });

  it("disables the Run button when there are no candidates", () => {
    vi.spyOn(agent, "runBestSymbolAgent").mockResolvedValue(makeResult());
    const { container } = render(<AGENTPane code="AGENT" />);
    const ta = container.querySelector(
      "#agent-candidates",
    ) as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: "" } });
    expect(
      screen.getByRole("button", { name: /run ranking/i }),
    ).toBeDisabled();
  });

  it("sets aria-busy on the Run button while loading", async () => {
    let resolve!: (r: BestSymbolAgentResult) => void;
    vi.spyOn(agent, "runBestSymbolAgent").mockReturnValue(
      new Promise<BestSymbolAgentResult>((r) => {
        resolve = r;
      }),
    );
    render(<AGENTPane code="AGENT" />);
    const runBtn = screen.getByRole("button", { name: /run ranking/i });
    fireEvent.click(runBtn);
    await waitFor(() => expect(runBtn).toHaveAttribute("aria-busy", "true"));
    // Loading skeleton is shown in the results area.
    expect(screen.getByTestId("agent-loading")).toBeInTheDocument();
    resolve(makeResult());
    await waitFor(() => expect(runBtn).toHaveAttribute("aria-busy", "false"));
  });
});

describe("AGENT pane — methodology / method disclosure (H1)", () => {
  it("shows the static deterministic-heuristic disclosure before any run", () => {
    vi.spyOn(agent, "runBestSymbolAgent").mockResolvedValue(makeResult());
    render(<AGENTPane code="AGENT" />);
    const disclosure = screen.getByTestId("agent-methodology");
    expect(disclosure).toBeInTheDocument();
    expect(disclosure.textContent ?? "").toMatch(/determ/i);
    // "SENTETİK" uses the Turkish dotted-İ which does not case-fold to ASCII
    // 'i'; match the case-stable "SENTET" stem instead.
    expect(disclosure.textContent ?? "").toMatch(/synthetic/i);
    // Honest about NOT being an AI/LLM.
    expect(disclosure.textContent ?? "").toMatch(/yapay zekâ|llm/i);
  });

  it("surfaces the backend method + methodology after a run", async () => {
    vi.spyOn(agent, "runBestSymbolAgent").mockResolvedValue(makeResult());
    render(<AGENTPane code="AGENT" />);
    fireEvent.click(screen.getByRole("button", { name: /run ranking/i }));
    await screen.findByText(/aggregating scored evidence rows/i);
    const disclosure = screen.getByTestId("agent-methodology");
    expect(disclosure.textContent ?? "").toMatch(
      /all_function_symbol_agent_v3_fast_probe/,
    );
  });
});

describe("AGENT pane — honest confidence relabel (H2)", () => {
  it("labels the evidence metric as signal density, not confidence", async () => {
    vi.spyOn(agent, "runBestSymbolAgent").mockResolvedValue(makeResult());
    render(<AGENTPane code="AGENT" />);
    fireEvent.click(screen.getByRole("button", { name: /run ranking/i }));
    await screen.findByText(/signal dens\./i);
    // The honest label is present and the misleading "conf" header is gone.
    expect(screen.getByText(/signal dens\./i)).toBeInTheDocument();
    expect(screen.queryByText(/^conf$/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/uncertainty/i)).not.toBeInTheDocument();
  });
});

describe("AGENT pane — live/probe mode toggle (H3)", () => {
  it("passes execute_functions:true by default (live execution is the default)", async () => {
    const spy = vi
      .spyOn(agent, "runBestSymbolAgent")
      .mockResolvedValue(
        makeResult({ method: "all_function_symbol_agent_v1_live" }),
      );
    render(<AGENTPane code="AGENT" />);
    fireEvent.click(screen.getByRole("button", { name: /run ranking/i }));
    await waitFor(() => expect(spy).toHaveBeenCalled());
    expect(spy).toHaveBeenLastCalledWith(
      expect.objectContaining({ execute_functions: true }),
      expect.anything(),
    );
    await screen.findByText(/live execution/i);
  });

  it("threads execute_functions:false once the synthetic dry run is chosen", async () => {
    const spy = vi
      .spyOn(agent, "runBestSymbolAgent")
      .mockResolvedValue(makeResult());
    render(<AGENTPane code="AGENT" />);
    const toggle = screen.getByRole("checkbox");
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: /run ranking/i }));
    await waitFor(() => expect(spy).toHaveBeenCalled());
    expect(spy).toHaveBeenLastCalledWith(
      expect.objectContaining({ execute_functions: false }),
      expect.anything(),
    );
    await screen.findAllByText(/fast probe/i);
  });
});

describe("AGENT pane — studio tab switch", () => {
  it("switches between the ranker and the agent studio", () => {
    const { container } = render(<AGENTPane code="AGENT" />);
    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((t) => t.textContent)).toEqual(["Ranker", "Agents"]);
    expect(container.querySelector("#agent-candidates")).not.toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "Agents" }));
    expect(container.querySelector("#agent-candidates")).toBeNull();
    expect(screen.getByRole("region", { name: /agent studio/i })).toBeInTheDocument();
  });
});

describe("AGENT pane — actionable rows (U1)", () => {
  it("navigates to DES when a ranked symbol button is clicked", async () => {
    vi.spyOn(agent, "runBestSymbolAgent").mockResolvedValue(
      makeResult({
        best: makeCandidate({ symbol: "SOLUSDT" }),
        ranked: [makeCandidate({ symbol: "SOLUSDT" })],
      }),
    );
    render(<AGENTPane code="AGENT" />);
    fireEvent.click(screen.getByRole("button", { name: /run ranking/i }));
    const symBtn = await screen.findByRole("button", {
      name: /open solusdt in des/i,
    });
    fireEvent.click(symBtn);
    expect(router.navigate).toHaveBeenCalledWith("/symbol/SOLUSDT/DES");
  });

  it("launches DES on Enter for keyboard parity", async () => {
    vi.spyOn(agent, "runBestSymbolAgent").mockResolvedValue(
      makeResult({
        best: makeCandidate({ symbol: "ETHUSDT" }),
        ranked: [makeCandidate({ symbol: "ETHUSDT" })],
      }),
    );
    render(<AGENTPane code="AGENT" />);
    fireEvent.click(screen.getByRole("button", { name: /run ranking/i }));
    const symBtn = await screen.findByRole("button", {
      name: /open ethusdt in des/i,
    });
    fireEvent.keyDown(symBtn, { key: "Enter" });
    expect(router.navigate).toHaveBeenCalledWith("/symbol/ETHUSDT/DES");
  });
});

describe("AGENT pane — result summary (U2)", () => {
  it("announces the ranked count + best symbol in a status region", async () => {
    vi.spyOn(agent, "runBestSymbolAgent").mockResolvedValue(
      makeResult({
        best: makeCandidate({ symbol: "BTCUSDT" }),
        ranked: [
          makeCandidate({ symbol: "BTCUSDT" }),
          makeCandidate({ symbol: "ETHUSDT" }),
        ],
      }),
    );
    render(<AGENTPane code="AGENT" />);
    fireEvent.click(screen.getByRole("button", { name: /run ranking/i }));
    const summary = await screen.findByText(/2 candidates ranked/i);
    expect(summary).toHaveTextContent(/best: BTCUSDT/);
    expect(summary).toHaveAttribute("role", "status");
  });
});

describe("AGENT pane — DataGrid a11y (DI2)", () => {
  it("gives both grids an aria-label", async () => {
    vi.spyOn(agent, "runBestSymbolAgent").mockResolvedValue(makeResult());
    render(<AGENTPane code="AGENT" />);
    fireEvent.click(screen.getByRole("button", { name: /run ranking/i }));
    await screen.findByRole("table", { name: /ranked candidates/i });
    expect(
      screen.getByRole("table", { name: /ranked candidates/i }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("table", {
        name: /function evidence for the best candidate/i,
      }),
    ).toBeInTheDocument();
  });

  it("renders score and signal-density as meters (not bare text)", async () => {
    vi.spyOn(agent, "runBestSymbolAgent").mockResolvedValue(makeResult());
    render(<AGENTPane code="AGENT" />);
    fireEvent.click(screen.getByRole("button", { name: /run ranking/i }));
    await screen.findByRole("table", { name: /ranked candidates/i });
    // At least one role=meter exists (score meter + density meter).
    expect(screen.getAllByRole("meter").length).toBeGreaterThanOrEqual(1);
  });

  it("clamps out-of-band score meter aria-valuenow to the ±3 band (P1)", async () => {
    // A backend score outside ±SCORE_BAND (e.g. 5.5 / -5.5) must NOT leak into
    // aria-valuenow — the ARIA meter spec requires valuenow ∈ [valuemin,valuemax].
    vi.spyOn(agent, "runBestSymbolAgent").mockResolvedValue(
      makeResult({
        best: makeCandidate({ symbol: "BTCUSDT", score: 5.5 }),
        ranked: [
          makeCandidate({ symbol: "BTCUSDT", score: 5.5 }),
          makeCandidate({ symbol: "ETHUSDT", score: -5.5 }),
        ],
      }),
    );
    render(<AGENTPane code="AGENT" />);
    fireEvent.click(screen.getByRole("button", { name: /run ranking/i }));
    await screen.findByRole("table", { name: /ranked candidates/i });

    // Score meters are labelled with a "score" prefix; density meters are not.
    const scoreMeters = screen
      .getAllByRole("meter")
      .filter((m) => /^score /i.test(m.getAttribute("aria-label") ?? ""));
    expect(scoreMeters.length).toBeGreaterThanOrEqual(2);

    const nows = scoreMeters.map((m) => m.getAttribute("aria-valuenow"));
    // The +5.5 row clamps to "3", the -5.5 row clamps to "-3" — never "5.5".
    expect(nows).toContain("3");
    expect(nows).toContain("-3");
    expect(nows).not.toContain("5.5");
    expect(nows).not.toContain("-5.5");

    // Every score meter's valuenow stays within [valuemin, valuemax].
    for (const m of scoreMeters) {
      const now = Number(m.getAttribute("aria-valuenow"));
      const min = Number(m.getAttribute("aria-valuemin"));
      const max = Number(m.getAttribute("aria-valuemax"));
      expect(now).toBeGreaterThanOrEqual(min);
      expect(now).toBeLessThanOrEqual(max);
    }
  });
});

describe("AGENT pane — error region (D2)", () => {
  it("renders the error inside a role=status live region", async () => {
    vi.spyOn(agent, "runBestSymbolAgent").mockRejectedValue(new Error("boom"));
    render(<AGENTPane code="AGENT" />);
    fireEvent.click(screen.getByRole("button", { name: /run ranking/i }));
    const err = await screen.findByTestId("agent-error");
    expect(err).toHaveAttribute("role", "status");
    expect(err).toHaveAttribute("aria-live", "polite");
    expect(err).toHaveTextContent(/boom/);
  });
});

describe("AGENT pane — data honesty", () => {
  it("renders only real backend ranked rows (no stub fallback)", async () => {
    vi.spyOn(agent, "runBestSymbolAgent").mockResolvedValue(
      makeResult({
        best: makeCandidate({ symbol: "NVDA" }),
        ranked: [makeCandidate({ symbol: "NVDA" })],
      }),
    );
    render(<AGENTPane code="AGENT" />);
    fireEvent.click(screen.getByRole("button", { name: /run ranking/i }));
    const grid = await screen.findByRole("table", { name: /ranked candidates/i });
    // Exactly one symbol launch affordance for the one mocked row.
    expect(within(grid).getAllByRole("button", { name: /in des/i })).toHaveLength(
      1,
    );
  });
});

describe("AGENT pane — evidence counts by data mode", () => {
  const modes = (overrides: Partial<AgentEvidenceModes> = {}): AgentEvidenceModes => ({
    live: 4,
    cached: 2,
    failed: 1,
    synthetic: 0,
    unreported: 0,
    data_mode_reported: true,
    cached_as_of: "2026-06-07T09:00:00Z",
    ...overrides,
  });

  it("shows live, cached and failed columns per candidate with the counts", async () => {
    const first = makeCandidate({ symbol: "AAPL", modes: modes() });
    const second = makeCandidate({ symbol: "MSFT", modes: modes({ live: 1, cached: 0, failed: 3 }) });
    vi.spyOn(agent, "runBestSymbolAgent").mockResolvedValue(
      makeResult({ best: first, ranked: [first, second] }),
    );
    render(<AGENTPane code="AGENT" />);
    fireEvent.click(screen.getByRole("button", { name: /run ranking/i }));
    const grid = await screen.findByRole("table", { name: /ranked candidates/i });
    const headers = within(grid).getAllByRole("columnheader").map((h) => h.textContent?.trim());
    expect(headers).toEqual(expect.arrayContaining(["live", "cached", "failed"]));
    const msftRow = within(grid).getByRole("row", { name: /MSFT/ });
    const cells = within(msftRow).getAllByRole("cell").map((c) => c.textContent?.trim());
    expect(cells).toEqual(expect.arrayContaining(["1", "0", "3"]));
  });

  it("writes an em dash, not zero, when the backend did not report a split", async () => {
    const candidate = makeCandidate({
      symbol: "NVDA",
      modes: modes({ live: null, cached: null, unreported: 4, data_mode_reported: false, cached_as_of: null }),
    });
    vi.spyOn(agent, "runBestSymbolAgent").mockResolvedValue(
      makeResult({ best: candidate, ranked: [candidate] }),
    );
    render(<AGENTPane code="AGENT" />);
    fireEvent.click(screen.getByRole("button", { name: /run ranking/i }));
    const grid = await screen.findByRole("table", { name: /ranked candidates/i });
    const row = within(grid).getByRole("row", { name: /NVDA/ });
    const cells = within(row).getAllByRole("cell").map((c) => c.textContent?.trim());
    // The last three cells are live, cached and failed: unreported split is a dash, failed is the real count.
    expect(cells.slice(-3)).toEqual(["—", "—", "1"]);
  });

  it("labels each evidence row with its data mode and the time it was fetched", async () => {
    const candidate = makeCandidate({
      symbol: "AAPL",
      top_evidence: [
        makeEvidence({ code: "QUOT", data_mode: "live", as_of: "2026-11-30T10:00:00+00:00" }),
        makeEvidence({ code: "DES", data_mode: "cached", as_of: "2026-11-30T09:30:00+00:00", from_cache: true }),
        makeEvidence({ code: "FA", data_mode: null }),
      ],
    });
    vi.spyOn(agent, "runBestSymbolAgent").mockResolvedValue(
      makeResult({ best: candidate, ranked: [candidate] }),
    );
    render(<AGENTPane code="AGENT" />);
    fireEvent.click(screen.getByRole("button", { name: /run ranking/i }));
    const grid = await screen.findByRole("table", { name: /function evidence/i });
    expect(within(grid).getByRole("row", { name: /QUOT/ })).toHaveTextContent(
      "live · 2026-11-30 10:00 UTC",
    );
    expect(within(grid).getByRole("row", { name: /DES/ })).toHaveTextContent(
      "cached · as of 2026-11-30 09:30 UTC",
    );
    expect(within(grid).getByRole("row", { name: /FA/ })).toHaveTextContent("no mode reported");
  });

  it("summarises the run's evidence by mode and names the oldest cached timestamp", async () => {
    const first = makeCandidate({ symbol: "AAPL", modes: modes({ live: 2, cached: 1, failed: 0, synthetic: 1, cached_as_of: "2026-06-06T08:00:00Z" }) });
    const second = makeCandidate({ symbol: "MSFT", modes: modes({ live: 3, cached: 0, failed: 2, synthetic: 0, cached_as_of: null }) });
    vi.spyOn(agent, "runBestSymbolAgent").mockResolvedValue(
      makeResult({ best: first, ranked: [first, second] }),
    );
    render(<AGENTPane code="AGENT" />);
    fireEvent.click(screen.getByRole("button", { name: /run ranking/i }));
    const summary = await screen.findByTestId("agent-evidence-summary");
    expect(summary).toHaveTextContent("live 5");
    expect(summary).toHaveTextContent("cached 1 (as of 2026-06-06T08:00:00Z)");
    expect(summary).toHaveTextContent("failed 2");
    expect(summary).toHaveTextContent("synthetic probe 1");
  });

  it("leaves a split as a dash in the summary when any candidate lacks it", async () => {
    const first = makeCandidate({ symbol: "AAPL", modes: modes() });
    const second = makeCandidate({ symbol: "MSFT", modes: modes({ live: null, cached: null, unreported: 2, data_mode_reported: false }) });
    vi.spyOn(agent, "runBestSymbolAgent").mockResolvedValue(
      makeResult({ best: first, ranked: [first, second] }),
    );
    render(<AGENTPane code="AGENT" />);
    fireEvent.click(screen.getByRole("button", { name: /run ranking/i }));
    const summary = await screen.findByTestId("agent-evidence-summary");
    expect(summary).toHaveTextContent("live — · cached —");
  });
});

describe("AGENT pane — live run honesty (wave 5)", () => {
  it("shows an offset timestamp converted to UTC, not with a wrong UTC label", async () => {
    const candidate = makeCandidate({
      symbol: "AAPL",
      top_evidence: [makeEvidence({ code: "QUOT", data_mode: "live", as_of: "2026-11-30T10:00:00+03:00" })],
    });
    vi.spyOn(agent, "runBestSymbolAgent").mockResolvedValue(
      makeResult({ best: candidate, ranked: [candidate] }),
    );
    render(<AGENTPane code="AGENT" />);
    fireEvent.click(screen.getByRole("button", { name: /run ranking/i }));
    const grid = await screen.findByRole("table", { name: /function evidence/i });
    expect(within(grid).getByRole("row", { name: /QUOT/ })).toHaveTextContent(
      "live · 2026-11-30 07:00 UTC",
    );
  });

  it("says when the time budget ended and rows were not started", async () => {
    const candidate = makeCandidate({ symbol: "AAPL", top_evidence: [] });
    vi.spyOn(agent, "runBestSymbolAgent").mockResolvedValue({
      ...makeResult({ best: null, ranked: [candidate] }),
      incomplete: true,
      skipped_count: 7,
    });
    render(<AGENTPane code="AGENT" />);
    fireEvent.click(screen.getByRole("button", { name: /run ranking/i }));
    expect(await screen.findByTestId("agent-incomplete")).toHaveTextContent(
      "Time budget reached: 7 function calls were not started",
    );
  });

  it("shows no budget notice for a complete run", async () => {
    const candidate = makeCandidate({ symbol: "AAPL", top_evidence: [] });
    vi.spyOn(agent, "runBestSymbolAgent").mockResolvedValue(
      makeResult({ best: null, ranked: [candidate] }),
    );
    render(<AGENTPane code="AGENT" />);
    fireEvent.click(screen.getByRole("button", { name: /run ranking/i }));
    await screen.findByTestId("agent-evidence-summary");
    expect(screen.queryByTestId("agent-incomplete")).toBeNull();
  });
});
