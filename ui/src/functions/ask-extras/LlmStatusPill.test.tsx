import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import type { LlmConfigResponse } from "@/lib/llm-config-api";

const fetchMock = vi.fn();
vi.mock("@/lib/llm-config-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/llm-config-api")>();
  return { ...actual, fetchLlmConfig: () => fetchMock() };
});

import { LlmStatusPill, llmStatusView } from "./LlmStatusPill";

function config(active: LlmConfigResponse["active"]): LlmConfigResponse {
  return {
    settings: {
      provider: active.provider,
      model: active.model,
      base_url: "",
      temperature: 0.2,
      max_tokens: 800,
      system_prompt: "",
      daily_cap_usd: 1,
    },
    providers: [],
    active,
    limits: {
      temperature: [0, 1],
      max_tokens: [1, 4000],
      daily_cap_usd: [0, 100],
      system_prompt_chars: 2000,
    },
    models_defaults: { anthropic: "", openai: "", openai_compatible: "" },
  };
}

describe("llmStatusView", () => {
  it("names the configured provider and model", () => {
    const view = llmStatusView(
      config({ provider: "anthropic", model: "claude-x", configured: true }),
    );
    expect(view.kind).toBe("configured");
    expect(view.label).toBe("Anthropic · claude-x");
  });

  it("warns when the chosen provider has no key", () => {
    const view = llmStatusView(
      config({ provider: "openai", model: "gpt-x", configured: false }),
    );
    expect(view.kind).toBe("not_configured");
    expect(view.tone).toBe("warn");
    expect(view.label).toBe("OpenAI not configured");
    expect(view.title).toContain("deterministic planner answers");
  });

  it("names the base URL for an OpenAI-compatible endpoint", () => {
    const view = llmStatusView(
      config({ provider: "openai_compatible", model: "", configured: false }),
    );
    expect(view.title).toContain("base URL");
    expect(view.label).toContain("OpenAI-compatible endpoint not configured");
  });

  it("states no model when none is set", () => {
    const view = llmStatusView(
      config({ provider: "anthropic", model: "", configured: true }),
    );
    expect(view.label).toBe("Anthropic · no model set");
  });
});

describe("LlmStatusPill", () => {
  beforeEach(() => {
    fetchMock.mockReset();
  });

  it("shows the active provider and model", async () => {
    fetchMock.mockResolvedValue(
      config({ provider: "anthropic", model: "claude-x", configured: true }),
    );
    render(<LlmStatusPill />);
    expect(await screen.findByText("Anthropic · claude-x")).toBeTruthy();
  });

  it("shows the no-longer-configured warning", async () => {
    fetchMock.mockResolvedValue(
      config({ provider: "anthropic", model: "claude-x", configured: false }),
    );
    render(<LlmStatusPill />);
    expect(await screen.findByText("Anthropic not configured")).toBeTruthy();
  });

  it("renders an explicit unavailable state when the read fails", async () => {
    fetchMock.mockRejectedValue(new Error("sidecar down"));
    render(<LlmStatusPill />);
    await waitFor(() => expect(screen.getByText("LLM status unavailable")).toBeTruthy());
  });

  it("re-reads the configuration when Preferences announces a change", async () => {
    fetchMock.mockResolvedValueOnce(
      config({ provider: "anthropic", model: "claude-x", configured: true }),
    );
    render(<LlmStatusPill />);
    expect(await screen.findByText("Anthropic · claude-x")).toBeTruthy();
    fetchMock.mockResolvedValueOnce(
      config({ provider: "openai", model: "gpt-4o-mini", configured: false }),
    );
    act(() => {
      window.dispatchEvent(new Event("showme:llm-config-changed"));
    });
    expect(await screen.findByText("OpenAI not configured")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
