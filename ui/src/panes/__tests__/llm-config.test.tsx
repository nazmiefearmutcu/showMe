/**
 * Preferences > LLM and API keys. The sidecar is mocked: these tests pin the
 * UI contract (masked status, write-only key input, honest test results,
 * disabled save until something changed), not the provider calls.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { KeyStatus, LlmConfigResponse } from "@/lib/llm-config-api";
import { useAppStore } from "@/lib/store";

const api = vi.hoisted(() => ({
  fetchLlmConfig: vi.fn(),
  fetchLlmModels: vi.fn(),
  saveLlmConfig: vi.fn(),
  testLlmConnection: vi.fn(),
  fetchKeys: vi.fn(),
  saveKey: vi.fn(),
  deleteKey: vi.fn(),
  testKey: vi.fn(),
}));

vi.mock("@/lib/llm-config-api", () => api);
vi.mock("@/lib/sidecar", () => ({
  sidecarFetch: vi.fn(async () => ({
    today_usd: 0,
    cap_usd: 1,
    remaining_usd: 1,
    exhausted: false,
    providers: [],
    entries: [],
  })),
}));
vi.mock("@/lib/secrets", () => ({
  deleteSecret: vi.fn(async () => false),
  listSecrets: vi.fn(async () => []),
  secretsBackend: vi.fn(async () => "browser"),
  setSecret: vi.fn(async () => undefined),
}));
vi.mock("@/lib/biometric", () => ({
  capabilities: vi.fn(async () => ({ biometry_available: false, biometry_kind: null })),
}));
vi.mock("@/lib/toast", () => ({
  toast: { success: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

import { LlmSection } from "../preferences_pane/llm";
import { ProviderKeysSection } from "../preferences_pane/secrets";

const llmConfig = (overrides: Partial<LlmConfigResponse> = {}): LlmConfigResponse => ({
  settings: {
    provider: "anthropic",
    model: "claude-haiku-4-5",
    base_url: "",
    temperature: 0,
    max_tokens: 512,
    system_prompt: "",
    daily_cap_usd: 1,
  },
  providers: [],
  active: { provider: "anthropic", model: "claude-haiku-4-5", configured: false },
  limits: {
    temperature: [0, 2],
    max_tokens: [1, 8192],
    daily_cap_usd: [0, 1000],
    system_prompt_chars: 2000,
  },
  models_defaults: {
    anthropic: "claude-haiku-4-5",
    openai: "gpt-4o-mini",
    openai_compatible: "",
  },
  ...overrides,
});

const keyRow = (overrides: Partial<KeyStatus> = {}): KeyStatus => ({
  id: "fred",
  label: "FRED (St. Louis Fed)",
  kind: "data",
  env: "FRED_API_KEY",
  note: "",
  configured: true,
  source: "keychain",
  masked: "••••4321",
  stored_in_vault: true,
  vault_error: null,
  testable: true,
  ...overrides,
});

beforeEach(() => {
  useAppStore.setState({ sidecarPort: 4321 });
  api.fetchLlmModels.mockResolvedValue({
    ok: true,
    models: ["claude-haiku-4-5", "claude-sonnet-4-5"],
    as_of: "2026-11-29T10:00:00+00:00",
    error: null,
    message: null,
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("LlmSection", () => {
  it("warns honestly when the active provider has no key", async () => {
    api.fetchLlmConfig.mockResolvedValue(llmConfig());
    render(<LlmSection />);
    expect(await screen.findByText(/No Anthropic key is set/)).toBeTruthy();
    expect(screen.getByText("Not configured")).toBeTruthy();
  });

  it("keeps save disabled until a field changes, then saves only through the form", async () => {
    api.fetchLlmConfig.mockResolvedValue(llmConfig());
    api.saveLlmConfig.mockResolvedValue(
      llmConfig({ settings: { ...llmConfig().settings, temperature: 0.5 } }),
    );
    render(<LlmSection />);
    const save = await screen.findByRole("button", { name: "Save settings" });
    expect((save as HTMLButtonElement).disabled).toBe(true);

    const temp = screen.getByLabelText("Temperature") as HTMLInputElement;
    fireEvent.change(temp, { target: { value: "0.5" } });
    expect(
      (screen.getByRole("button", { name: "Save settings" }) as HTMLButtonElement).disabled,
    ).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Save settings" }));

    await waitFor(() => expect(api.saveLlmConfig).toHaveBeenCalledTimes(1));
    expect(api.saveLlmConfig.mock.calls[0][0]).toMatchObject({
      provider: "anthropic",
      temperature: 0.5,
    });
  });

  it("switching provider resets the model to that provider's default", async () => {
    api.fetchLlmConfig.mockResolvedValue(llmConfig());
    render(<LlmSection />);
    fireEvent.click(await screen.findByRole("tab", { name: "OpenAI" }));
    await waitFor(() => expect(screen.getByDisplayValue("gpt-4o-mini")).toBeTruthy());
    expect(screen.queryByDisplayValue("claude-haiku-4-5")).toBeNull();
  });

  it("reports the latency of a successful test", async () => {
    api.fetchLlmConfig.mockResolvedValue(llmConfig());
    api.testLlmConnection.mockResolvedValue({
      ok: true,
      latency_ms: 412,
      model: "claude-haiku-4-5",
      error: null,
      message: null,
    });
    render(<LlmSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Test connection" }));
    expect(await screen.findByText(/Connected · 412 ms · claude-haiku-4-5/)).toBeTruthy();
    expect(api.testLlmConnection).toHaveBeenCalledWith("anthropic", "claude-haiku-4-5", "");
  });

  it("shows the exact provider error when the test fails", async () => {
    api.fetchLlmConfig.mockResolvedValue(llmConfig());
    api.testLlmConnection.mockResolvedValue({
      ok: false,
      latency_ms: 88,
      error: "http_error",
      message: "HTTP 401 unauthorized (key rejected)",
    });
    render(<LlmSection />);
    fireEvent.click(await screen.findByRole("button", { name: "Test connection" }));
    expect(await screen.findByText(/HTTP 401 unauthorized \(key rejected\)/)).toBeTruthy();
  });

  it("shows the reason when the model list cannot be loaded", async () => {
    api.fetchLlmConfig.mockResolvedValue(llmConfig());
    api.fetchLlmModels.mockResolvedValue({
      ok: false,
      models: [],
      as_of: null,
      error: "no_key",
      message: "No anthropic key is saved or set in the environment.",
    });
    render(<LlmSection />);
    expect(await screen.findByText(/No anthropic key is saved/)).toBeTruthy();
  });
});

describe("ProviderKeysSection", () => {
  it("shows a masked status and never the raw key", async () => {
    api.fetchKeys.mockResolvedValue({ providers: [keyRow()], backend: "os_vault" });
    render(<ProviderKeysSection />);
    expect(await screen.findByText("Saved in OS vault")).toBeTruthy();
    expect(screen.getByText("••••4321")).toBeTruthy();
    expect(document.body.textContent ?? "").not.toMatch(/sk-|vault-key/);
  });

  it("saves a typed key, clears the input, and shows the new status", async () => {
    api.fetchKeys.mockResolvedValue({
      providers: [
        keyRow({ configured: false, source: null, masked: null, stored_in_vault: false }),
      ],
      backend: "os_vault",
    });
    api.saveKey.mockResolvedValue(keyRow({ masked: "••••wxyz" }));
    render(<ProviderKeysSection />);
    const input = (await screen.findByLabelText(
      "FRED (St. Louis Fed) API key",
    )) as HTMLInputElement;
    expect(input.type).toBe("password");
    fireEvent.change(input, { target: { value: "fred-typed-wxyz" } });
    fireEvent.click(
      within(screen.getByRole("form", { name: "FRED (St. Louis Fed) key" })).getByRole(
        "button",
        { name: "Save" },
      ),
    );
    await waitFor(() =>
      expect(api.saveKey).toHaveBeenCalledWith("fred", "fred-typed-wxyz"),
    );
    await waitFor(() =>
      expect(
        (screen.getByLabelText("FRED (St. Louis Fed) API key") as HTMLInputElement).value,
      ).toBe(""),
    );
    expect(await screen.findByText("••••wxyz")).toBeTruthy();
  });

  it("removes a vault key through the labelled Remove button", async () => {
    api.fetchKeys.mockResolvedValue({ providers: [keyRow()], backend: "os_vault" });
    api.deleteKey.mockResolvedValue({
      deleted: true,
      status: keyRow({
        configured: false,
        source: null,
        masked: null,
        stored_in_vault: false,
      }),
    });
    render(<ProviderKeysSection />);
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Remove FRED (St. Louis Fed) key from the vault",
      }),
    );
    await waitFor(() => expect(api.deleteKey).toHaveBeenCalledWith("fred"));
    expect(await screen.findByText("Removed from the OS vault.")).toBeTruthy();
  });

  it("explains when the OS vault is unavailable and disables entry", async () => {
    api.fetchKeys.mockResolvedValue({
      providers: [
        keyRow({
          configured: false,
          source: null,
          masked: null,
          stored_in_vault: false,
          vault_error: "OS vault read failed: NoKeyringError",
        }),
      ],
      backend: "os_vault",
    });
    render(<ProviderKeysSection />);
    expect(
      await screen.findByText(/OS vault unavailable: OS vault read failed/),
    ).toBeTruthy();
    expect(
      (screen.getByLabelText("FRED (St. Louis Fed) API key") as HTMLInputElement).disabled,
    ).toBe(true);
  });

  it("notes when an environment variable overrides a saved key", async () => {
    api.fetchKeys.mockResolvedValue({
      providers: [keyRow({ source: "environment", masked: "••••9999" })],
      backend: "os_vault",
    });
    render(<ProviderKeysSection />);
    expect(await screen.findByText("From environment")).toBeTruthy();
    expect(screen.getByText(/environment variable is active/)).toBeTruthy();
  });
});
