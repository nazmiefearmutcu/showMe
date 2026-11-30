/**
 * Agent studio, Teams section: list and save teams, run a team, and show the
 * honest state (no model called, per-member traces). All sidecar calls are
 * spied, so the suite never touches the backend.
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
import { AgentStudio } from "./AgentStudio";
import * as studio from "@/lib/agent-studio";

const ALPHA: studio.StudioAgent = {
  id: "a1",
  name: "Alpha",
  description: "",
  instructions: "",
  functions: ["DES"],
  model: "none",
  created_at: "2026-11-01T00:00:00+00:00",
  updated_at: "2026-11-01T00:00:00+00:00",
};

const BETA: studio.StudioAgent = {
  ...ALPHA,
  id: "a2",
  name: "Beta",
  functions: ["DES", "TSTX"],
};

const DESK: studio.StudioTeam = {
  id: "t1",
  name: "Desk",
  description: "",
  mode: "parallel",
  members: ["a1", "a2"],
  leader_id: null,
  created_at: "2026-11-01T00:00:00+00:00",
  updated_at: "2026-11-01T00:00:00+00:00",
};

function traceRun(name: string): studio.AgentTestResult {
  return {
    agent_id: name,
    agent_name: name,
    query: "q",
    symbol: null,
    trace: [
      {
        code: "DES",
        status: "ok",
        data_mode: "live",
        rows: 1,
        elapsed_ms: 12,
        reason: "",
      },
    ],
    answered: 1,
    failed: 0,
    injected_memory: [],
    narrative: "1 of 1 allowed functions answered",
    elapsed_ms: 12,
    completed_at: "2026-11-01T00:00:00+00:00",
  };
}

const RUN_RESULT: studio.TeamRunResult = {
  team_id: "t1",
  team_name: "Desk",
  mode: "parallel",
  leader_id: null,
  leader_name: null,
  query: "quote",
  symbol: null,
  members: [
    {
      agent_id: "a1",
      agent_name: "Alpha",
      status: "ok",
      answered: 1,
      failed: 0,
      excluded_functions: [],
      run: traceRun("Alpha"),
    },
    {
      agent_id: "a2",
      agent_name: "Beta",
      status: "ok",
      answered: 1,
      failed: 0,
      excluded_functions: ["TSTTRADE"],
      run: traceRun("Beta"),
    },
  ],
  llm: { available: false, called: false, model: null, cost_usd: 0, error: null },
  delegation: null,
  synthesis: null,
  answered: 2,
  failed: 0,
  narrative: "2 members ran at the same time. No language model was called.",
  elapsed_ms: 30,
  completed_at: "2026-11-01T00:00:00+00:00",
};

beforeEach(() => {
  vi.spyOn(studio, "listStudioAgents").mockResolvedValue([ALPHA, BETA]);
  vi.spyOn(studio, "listStudioMemory").mockResolvedValue([]);
  vi.spyOn(studio, "listStudioSchedules").mockResolvedValue([]);
  vi.spyOn(studio, "listStudioScheduleRuns").mockResolvedValue([]);
  vi.spyOn(studio, "listStudioTeams").mockResolvedValue({
    teams: [DESK],
    llm: { available: false, provider: null, reason: "no LLM API key configured" },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

async function openTeams() {
  render(<AgentStudio hidden={false} />);
  fireEvent.click(await screen.findByRole("tab", { name: "Teams" }));
  return screen.findByRole("button", { name: /Desk/ });
}

describe("Agent studio teams", () => {
  it("lists saved teams and says plainly when no model is configured", async () => {
    await openTeams();
    expect(screen.getByRole("note")).toHaveTextContent("No model provider is configured");
    expect(screen.getByRole("note")).toHaveTextContent("no LLM API key configured");
  });

  it("runs the selected team and shows each member's trace with an honest no-model line", async () => {
    const run = vi.spyOn(studio, "runStudioTeam").mockResolvedValue(RUN_RESULT);
    fireEvent.click(await openTeams());
    fireEvent.change(screen.getByRole("textbox", { name: "Query" }), {
      target: { value: "quote" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Run team" }));

    await waitFor(() =>
      expect(run).toHaveBeenCalledWith("t1", { query: "quote", symbol: undefined }),
    );
    const result = await screen.findByTestId("team-run-result");
    expect(within(result).getByRole("status")).toHaveTextContent(
      "No language model was called.",
    );
    expect(
      within(result).getByRole("region", { name: "Member Alpha" }),
    ).toBeInTheDocument();
    expect(within(result).getByRole("region", { name: "Member Beta" })).toHaveTextContent(
      "Not run (not read-only): TSTTRADE",
    );
    expect(within(result).getAllByRole("table", { name: /function trace/ })).toHaveLength(
      2,
    );
  });

  it("saves a leader team with the chosen leader and mode", async () => {
    const save = vi.spyOn(studio, "saveStudioTeam").mockResolvedValue({
      ...DESK,
      mode: "leader",
      leader_id: "a2",
    });
    fireEvent.click(await openTeams());
    fireEvent.change(screen.getByRole("combobox", { name: "Mode" }), {
      target: { value: "leader" },
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Leader" }), {
      target: { value: "a2" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save team" }));

    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(
        {
          name: "Desk",
          description: "",
          mode: "leader",
          llm_profile: "fast",
          members: ["a1", "a2"],
          leader_id: "a2",
        },
        "t1",
      ),
    );
  });

  it("saves the leader model profile the user picked", async () => {
    const save = vi.spyOn(studio, "saveStudioTeam").mockResolvedValue({
      ...DESK,
      mode: "leader",
      leader_id: "a2",
      llm_profile: "deep",
    });
    fireEvent.click(await openTeams());
    fireEvent.change(screen.getByRole("combobox", { name: "Mode" }), {
      target: { value: "leader" },
    });
    fireEvent.change(screen.getByLabelText("Model profile"), { target: { value: "deep" } });
    fireEvent.click(screen.getByRole("button", { name: "Save team" }));
    await waitFor(() =>
      expect(save).toHaveBeenCalledWith(expect.objectContaining({ llm_profile: "deep" }), "t1"),
    );
  });

  it("shows the merged parallel result as one table with the member on every row", async () => {
    const merged: studio.TeamRunResult = {
      ...RUN_RESULT,
      merged: [
        { agent_id: "a1", agent_name: "Alpha", code: "DES", status: "ok", data_mode: "live", rows: 1, reason: "" },
        { agent_id: "a2", agent_name: "Beta", code: "TSTX", status: "error", data_mode: "exception", rows: null, reason: "upstream down" },
      ],
    };
    vi.spyOn(studio, "runStudioTeam").mockResolvedValue(merged);
    fireEvent.click(await openTeams());
    fireEvent.change(screen.getByRole("textbox", { name: "Query" }), { target: { value: "quote" } });
    fireEvent.click(screen.getByRole("button", { name: "Run team" }));
    const grid = await screen.findByRole("table", { name: "Merged parallel result" });
    expect(within(grid).getByText("Alpha")).toBeInTheDocument();
    expect(within(grid).getByText("TSTX")).toBeInTheDocument();
    expect(within(grid).getByText("live")).toBeInTheDocument();
    expect(within(grid).getByText("n/a")).toBeInTheDocument();
  });

  it("does not offer a run before the team is saved", async () => {
    await openTeams();
    fireEvent.click(screen.getByRole("button", { name: "New team" }));
    expect(screen.queryByRole("button", { name: "Run team" })).not.toBeInTheDocument();
    expect(screen.getByText("Save the team to run it.")).toBeInTheDocument();
  });
});
