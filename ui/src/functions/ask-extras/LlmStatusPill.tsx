/**
 * Header pill showing which LLM provider and model the planner and agents use,
 * with a warning when the chosen provider has no key (or is no longer configured).
 *
 * Read-only: it reads GET /api/llm/config once on mount. The Preferences pane
 * owns changes. Nothing is shown while the first read is in flight (no flicker),
 * and a failed read renders an explicit "unavailable" state instead of a guess.
 */
import { useEffect, useState } from "react";
import { Pill } from "@/design-system";
import {
  fetchLlmConfig,
  LLM_CONFIG_CHANGED_EVENT,
  type LlmConfigResponse,
  type LlmProvider,
} from "@/lib/llm-config-api";

const PROVIDER_LABEL: Record<LlmProvider, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  openai_compatible: "OpenAI-compatible endpoint",
};

export type LlmStatusView =
  | { kind: "configured"; tone: "accent"; label: string; title: string }
  | { kind: "not_configured"; tone: "warn"; label: string; title: string }
  | { kind: "unavailable"; tone: "muted"; label: string; title: string };

/** Pure mapping from the config payload to what the pill shows (exported for tests). */
export function llmStatusView(config: LlmConfigResponse): LlmStatusView {
  const provider = config.active.provider;
  const name = PROVIDER_LABEL[provider] ?? provider;
  const model = config.active.model || "no model set";
  if (config.active.configured) {
    return {
      kind: "configured",
      tone: "accent",
      label: `${name} · ${model}`,
      title: `Active LLM provider ${name}, model ${model}. Change it under Preferences.`,
    };
  }
  return {
    kind: "not_configured",
    tone: "warn",
    label: `${name} not configured`,
    title: `${name} is the chosen provider but has no usable key${
      provider === "openai_compatible" ? " or base URL" : ""
    } right now, so the deterministic planner answers. Fix it under Preferences.`,
  };
}

type LoadState =
  { status: "loading" } | { status: "error" } | { status: "ready"; view: LlmStatusView };

export function LlmStatusPill() {
  const [state, setState] = useState<LoadState>({ status: "loading" });
  // Bumped when Preferences changes the provider, model or a key, so the pill re-reads.
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onChanged = () => setRevision((n) => n + 1);
    window.addEventListener(LLM_CONFIG_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(LLM_CONFIG_CHANGED_EVENT, onChanged);
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetchLlmConfig()
      .then((config) => {
        if (cancelled) return;
        if (!config?.active) {
          setState({ status: "error" });
          return;
        }
        setState({ status: "ready", view: llmStatusView(config) });
      })
      .catch(() => {
        if (!cancelled) setState({ status: "error" });
      });
    return () => {
      cancelled = true;
    };
  }, [revision]);

  if (state.status === "loading") return null;
  if (state.status === "error") {
    return (
      <span title="The sidecar did not answer the LLM settings request. Check Preferences once the app is running.">
        <Pill
          tone="muted"
          variant="soft"
          withDot={false}
          aria-label="LLM provider status unavailable"
        >
          LLM status unavailable
        </Pill>
      </span>
    );
  }
  const { view } = state;
  return (
    <span title={view.title}>
      <Pill
        tone={view.tone}
        variant="soft"
        withDot={false}
        aria-label={`${view.label}. ${view.title}`}
      >
        {view.label}
      </Pill>
    </span>
  );
}
