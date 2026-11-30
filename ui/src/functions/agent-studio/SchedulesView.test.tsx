/**
 * Scheduled queries view: model readiness, LLM answer mode, blocked runs and the
 * ASK panel. Every sidecar call is spied; the suite never touches the backend.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ScheduledQueriesPanel,
  SchedulesView,
  describeReadiness,
  llmReadiness,
} from "./SchedulesView";
import * as studio from "@/lib/agent-studio";
import * as sidecar from "@/lib/sidecar";

const AGENT: studio.StudioAgent = {
  id: "a1",
  name: "Value scout",
  description: "",
  instructions: "",
  functions: ["DES"],
  model: "none",
  created_at: "2026-11-01T00:00:00+00:00",
  updated_at: "2026-11-01T00:00:00+00:00",
};

const SCHEDULE: studio.StudioSchedule = {
  id: "s1",
  agent_id: "a1",
  agent_name: "Value scout",
  query: "daily desk",
  interval_minutes: 60,
  enabled: true,
  created_at: "2026-11-01T00:00:00+00:00",
  last_run_at: "2026-11-30T09:00:00+00:00",
  run_count: 3,
  mode: "llm",
  last_status: "blocked",
  last_block_reason: "cost_cap",
};

const BLOCKED_RUN: studio.StudioRun = {
  id: "r1",
  schedule_id: "s1",
  agent_id: "a1",
  agent_name: "Value scout",
  status: "blocked",
  block_reason: "cost_cap",
  method: "none",
  answered: 0,
  failed: 0,
  summary:
    "Daily LLM cap reached: 1.2500 of 1.00 USD spent today. This LLM schedule did not run.",
  started_at: "2026-11-30T09:00:00+00:00",
  elapsed_ms: 2,
};

const LLM_RUN: studio.StudioRun = {
  id: "r2",
  schedule_id: "s1",
  agent_id: "a1",
  agent_name: "Value scout",
  status: "ok",
  method: "llm",
  model: "claude-haiku-4-5",
  provider: "anthropic",
  cost_usd: 0.0021,
  narrative: "Desk data answered from live sources [1].",
  answered: 1,
  failed: 0,
  summary: "Desk data answered from live sources [1].",
  started_at: "2026-11-30T08:00:00+00:00",
  elapsed_ms: 812,
};

function costResponse(overrides: Record<string, unknown> = {}) {
  return {
    today_usd: 0.02,
    cap_usd: 1,
    remaining_usd: 0.98,
    exhausted: false,
    providers: [{ name: "anthropic", model: "claude-haiku-4-5" }],
    ...overrides,
  };
}

beforeEach(() => {
  vi.spyOn(sidecar, "sidecarFetch").mockResolvedValue(costResponse());
  vi.spyOn(studio, "listStudioScheduleRuns").mockResolvedValue([BLOCKED_RUN, LLM_RUN]);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("readiness of the model", () => {
  it("reads a configured key as ready, with spend and cap", () => {
    const readiness = llmReadiness(costResponse());
    expect(readiness.keyed).toBe(true);
    expect(describeReadiness(readiness)).toEqual({
      tone: "ok",
      text: "Model key set · $0.0200 of $1.00 spent today. LLM schedules run when they are due.",
    });
  });

  it("names a missing key without showing a zero spend", () => {
    const readiness = llmReadiness(
      costResponse({ providers: [{ name: "openai_compatible", model: "llama" }] }),
    );
    expect(readiness.keyed).toBe(false);
    const line = describeReadiness(readiness);
    expect(line.tone).toBe("warn");
    expect(line.text).toContain("No Anthropic or OpenAI key is set");
  });

  it("says when the daily cap is reached", () => {
    const line = describeReadiness(
      llmReadiness(costResponse({ today_usd: 1.25, exhausted: true })),
    );
    expect(line.tone).toBe("warn");
    expect(line.text).toContain("Daily LLM cap reached ($1.2500 of $1.00 spent today)");
  });
});

describe("SchedulesView — LLM answers", () => {
  it("shows the model status with its source and time", async () => {
    render(
      <SchedulesView
        agents={[AGENT]}
        schedules={[]}
        onChanged={async () => undefined}
        onNotice={() => undefined}
      />,
    );
    const status = await screen.findByRole("status", { name: "Model status" });
    await waitFor(() => expect(status).toHaveTextContent("Model key set"));
    expect(status).toHaveTextContent("source /api/llm/cost");
  });

  it("states that the model status is unavailable instead of showing a guess", async () => {
    vi.spyOn(sidecar, "sidecarFetch").mockRejectedValue(new Error("sidecar offline"));
    render(
      <SchedulesView
        agents={[AGENT]}
        schedules={[]}
        onChanged={async () => undefined}
        onNotice={() => undefined}
      />,
    );
    expect(await screen.findByRole("status", { name: "Model status" })).toHaveTextContent(
      "Model status unavailable: sidecar offline",
    );
  });

  it("creates an LLM schedule only when the LLM answer is chosen", async () => {
    const create = vi.spyOn(studio, "createStudioSchedule").mockResolvedValue(SCHEDULE);
    render(
      <SchedulesView
        agents={[AGENT]}
        schedules={[]}
        onChanged={async () => undefined}
        onNotice={() => undefined}
      />,
    );
    fireEvent.change(screen.getByLabelText("Answer mode"), { target: { value: "llm" } });
    fireEvent.click(screen.getByRole("button", { name: "Add schedule" }));
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith({
        agent_id: "a1",
        query: "",
        interval_minutes: 60,
        mode: "llm",
      }),
    );
  });

  it("marks a schedule whose last attempt was blocked and says why", async () => {
    render(
      <SchedulesView
        agents={[AGENT]}
        schedules={[SCHEDULE]}
        onChanged={async () => undefined}
        onNotice={() => undefined}
      />,
    );
    const list = await screen.findByRole("list", { name: "Schedules" });
    expect(list).toHaveTextContent("LLM summary");
    expect(list).toHaveTextContent("last run blocked: daily LLM cap reached");
    expect(list).toHaveTextContent("runs 3");
  });

  it("shows blocked runs with their reason and LLM runs with the model text", async () => {
    render(
      <SchedulesView
        agents={[AGENT]}
        schedules={[SCHEDULE]}
        onChanged={async () => undefined}
        onNotice={() => undefined}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "History" }));
    const grid = await screen.findByRole("table", { name: "Schedule run history" });
    await waitFor(() => expect(grid).toHaveTextContent("blocked: daily LLM cap reached"));
    expect(grid).toHaveTextContent("LLM summary");
    expect(grid).toHaveTextContent("Desk data answered from live sources [1].");
  });
});

describe("ScheduledQueriesPanel (ASK view)", () => {
  it("loads agents and schedules and shows them under the Scheduled queries section", async () => {
    vi.spyOn(studio, "listStudioAgents").mockResolvedValue([AGENT]);
    vi.spyOn(studio, "listStudioSchedules").mockResolvedValue([SCHEDULE]);
    render(<ScheduledQueriesPanel onNotice={() => undefined} />);
    const section = await screen.findByRole("region", { name: "Scheduled queries" });
    expect(await screen.findByRole("list", { name: "Schedules" })).toBeInTheDocument();
    expect(section).toHaveTextContent("Value scout");
  });

  it("says so when the schedules cannot be read", async () => {
    vi.spyOn(studio, "listStudioAgents").mockRejectedValue(new Error("store locked"));
    vi.spyOn(studio, "listStudioSchedules").mockResolvedValue([]);
    render(<ScheduledQueriesPanel onNotice={() => undefined} />);
    expect(
      await screen.findByText("Schedules unavailable: store locked"),
    ).toBeInTheDocument();
  });
});
