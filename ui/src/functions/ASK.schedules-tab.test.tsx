/**
 * ASK pane, Schedules tab: scheduled queries are reachable from ASK. Schedules
 * come from the backend (agents and schedules are read; the list refreshes by
 * itself). The sidecar is mocked; the suite never touches the network.
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ASKPane } from "./ASK";

vi.mock("@/lib/sidecar", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sidecar")>();
  return {
    ...actual,
    sidecarFetch: vi.fn(),
    waitForSidecarReady: vi.fn(async () => "http://127.0.0.1:9"),
    loadSidecarAuthToken: vi.fn(async () => null),
  };
});

import { sidecarFetch } from "@/lib/sidecar";
const sidecarMock = sidecarFetch as unknown as ReturnType<typeof vi.fn>;

function answerFor(url: string): unknown {
  if (url.includes("/api/agents/studio/schedules")) {
    return {
      schedules: [
        {
          id: "s1",
          agent_id: "a1",
          agent_name: "Value scout",
          query: "daily desk",
          interval_minutes: 60,
          enabled: true,
          created_at: "2026-11-29T10:00:00Z",
          last_run_at: null,
          run_count: 0,
          mode: "llm",
        },
      ],
    };
  }
  if (url.includes("/api/agents/studio/agents")) {
    return {
      agents: [
        {
          id: "a1",
          name: "Value scout",
          description: "",
          instructions: "",
          functions: ["DES"],
          model: "none",
          created_at: "2026-11-29T10:00:00Z",
          updated_at: "2026-11-29T10:00:00Z",
        },
      ],
    };
  }
  if (url.includes("/api/llm/cost")) {
    return { today_usd: 0, cap_usd: 1, remaining_usd: 1, exhausted: false, providers: [] };
  }
  return { sessions: [], tasks: [], count: 0, rows: [] };
}

beforeEach(() => {
  sidecarMock.mockReset();
  sidecarMock.mockImplementation(async (path: string) => answerFor(path));
});

afterEach(() => cleanup());

describe("ASK Schedules tab", () => {
  it("opens the scheduled queries from the ASK tab strip", async () => {
    render(<ASKPane code="ASK" />);
    fireEvent.click(screen.getByRole("tab", { name: "Schedules" }));
    const section = await screen.findByRole("region", { name: "Scheduled queries" });
    await waitFor(() => expect(section).toHaveTextContent("Value scout"));
    expect(section).toHaveTextContent("LLM summary");
    expect(section).toHaveTextContent("No Anthropic or OpenAI key is set");
  });
});
