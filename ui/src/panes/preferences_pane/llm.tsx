import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Card, CardBody, CardHeader, Pill, Tabs } from "@/design-system";
import { useAppStore } from "@/lib/store";
import { sidecarFetch } from "@/lib/sidecar";
import { usePaneIsVisible } from "@/lib/pane-visibility";
import {
  fetchLlmConfig,
  fetchLlmModels,
  saveLlmConfig,
  testLlmConnection,
  type ConnectionTestResult,
  type LlmConfigResponse,
  type LlmProvider,
  type LlmSettings,
  type ModelListResult,
} from "@/lib/llm-config-api";
import type { LlmCost } from "./_types";
import { SummaryStat } from "./migration";
import "./llm-secrets.css";

const PROVIDER_TABS: { id: LlmProvider; label: string }[] = [
  { id: "anthropic", label: "Anthropic" },
  { id: "openai", label: "OpenAI" },
  { id: "openai_compatible", label: "Local / compatible" },
];

const PROVIDER_LABEL: Record<LlmProvider, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  openai_compatible: "OpenAI-compatible endpoint",
};

function sameSettings(a: LlmSettings, b: LlmSettings): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function LlmSection() {
  const port = useAppStore((s) => s.sidecarPort);
  const visible = usePaneIsVisible();
  const [config, setConfig] = useState<LlmConfigResponse | null>(null);
  const [draft, setDraft] = useState<LlmSettings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [models, setModels] = useState<ModelListResult | null>(null);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<ConnectionTestResult | null>(null);

  const applyConfig = (next: LlmConfigResponse) => {
    setConfig(next);
    setDraft(next.settings);
  };

  useEffect(() => {
    if (!port) return;
    let cancelled = false;
    fetchLlmConfig()
      .then((next) => {
        if (!cancelled) {
          applyConfig(next);
          setLoadError(null);
        }
      })
      .catch((err) => {
        if (!cancelled) setLoadError(errorText(err));
      });
    return () => {
      cancelled = true;
    };
  }, [port]);

  const savedSettings = config?.settings ?? null;
  const dirty = !!draft && !!savedSettings && !sameSettings(draft, savedSettings);
  const provider = draft?.provider ?? "anthropic";
  const providerKeyStatus = config?.providers.find((p) => p.id === provider) ?? null;

  // Models load automatically for the chosen provider (a GET, no completion is
  // made). A local endpoint lists from its saved base URL.
  const listBaseUrl = provider === "openai_compatible" ? (savedSettings?.base_url ?? "") : "";
  const modelsKey = `${config ? "ready" : "wait"}|${provider}|${listBaseUrl}|${providerKeyStatus?.configured ? "k" : "-"}`;
  useEffect(() => {
    if (!port || !visible || !config) return;
    let cancelled = false;
    setModelsLoading(true);
    fetchLlmModels(provider, listBaseUrl)
      .then((res) => {
        if (!cancelled) setModels(res);
      })
      .catch((err) => {
        if (!cancelled)
          setModels({ ok: false, models: [], as_of: null, error: "request_failed", message: errorText(err) });
      })
      .finally(() => {
        if (!cancelled) setModelsLoading(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by modelsKey on purpose
  }, [modelsKey, port, visible]);

  const update = <K extends keyof LlmSettings>(key: K, value: LlmSettings[K]) => {
    setDraft((prev) => (prev ? { ...prev, [key]: value } : prev));
    setSaveError(null);
    setTestResult(null);
  };

  const onProviderChange = (next: LlmProvider) => {
    if (!config || !draft) return;
    setDraft({ ...draft, provider: next, model: config.models_defaults[next] ?? "" });
    setSaveError(null);
    setTestResult(null);
  };

  const onSave = async (event: FormEvent) => {
    event.preventDefault();
    if (!draft || !dirty) return;
    setSaving(true);
    setSaveError(null);
    try {
      const next = await saveLlmConfig(draft);
      applyConfig(next);
    } catch (err) {
      setSaveError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const onTest = async () => {
    if (!draft) return;
    setTesting(true);
    setTestResult(null);
    try {
      setTestResult(await testLlmConnection(draft.provider, draft.model, draft.base_url));
    } catch (err) {
      setTestResult({ ok: false, latency_ms: null, error: "request_failed", message: errorText(err) });
    } finally {
      setTesting(false);
    }
  };

  const modelOptions = useMemo(() => {
    const ids = models?.ok ? models.models : [];
    if (draft?.model && !ids.includes(draft.model)) return [draft.model, ...ids];
    return ids;
  }, [models, draft?.model]);

  const activeWarning =
    config && !config.active.configured
      ? provider === "openai_compatible"
        ? "Set a base URL and model to use a local or compatible endpoint. Until then the deterministic planner answers."
        : `No ${PROVIDER_LABEL[provider]} key is set, so the deterministic planner answers. Add the key under API keys below.`
      : null;

  return (
    <Card>
      <CardHeader
        trailing={
          config ? (
            <Pill tone={config.active.configured ? "positive" : "warn"} withDot={false}>
              {config.active.configured
                ? `${PROVIDER_LABEL[config.active.provider]} · ${config.active.model || "no model"}`
                : "Not configured"}
            </Pill>
          ) : null
        }
      >
        LLM provider and model
      </CardHeader>
      <CardBody>
        <p className="about-llm-desc">
          The chosen provider drives AI Chat, agents and the natural-language planner. Keys are read from the
          environment first, then from the OS vault. The model list is read from the provider when a key is set (a
          list request, no completion). A completion is sent only when you press Test.
        </p>

        {loadError && (
          <div role="alert" className="about-llm-error">
            Could not load LLM settings: {loadError}
          </div>
        )}

        {draft && (
          <form onSubmit={onSave} aria-label="LLM settings" className="llm-form">
            <Tabs
              variant="segmented"
              ariaLabel="Active LLM provider"
              items={PROVIDER_TABS}
              active={provider}
              onChange={(id) => onProviderChange(id as LlmProvider)}
            />

            {activeWarning && (
              <p className="u-text-11 u-text-warn" role="status">
                {activeWarning}
              </p>
            )}

            <div className="llm-form__grid">
              <label className="ds-field">
                <span className="ds-field__label">Model</span>
                <input
                  className="ds-field__input"
                  list="llm-model-options"
                  value={draft.model}
                  placeholder={provider === "openai_compatible" ? "e.g. llama3.1" : config?.models_defaults[provider]}
                  onChange={(e) => update("model", e.target.value)}
                  aria-describedby="llm-model-status"
                />
                <datalist id="llm-model-options">
                  {modelOptions.map((m) => (
                    <option key={m} value={m} />
                  ))}
                </datalist>
                <span id="llm-model-status" className="ds-field__hint" aria-live="polite">
                  {modelsLoading && "Loading models…"}
                  {!modelsLoading && models?.ok && `${models.models.length} models from ${PROVIDER_LABEL[provider]} · as of ${models.as_of?.slice(11, 16) ?? "—"} UTC`}
                  {!modelsLoading && models && !models.ok && (models.message ?? "Model list unavailable")}
                </span>
              </label>

              {provider === "openai_compatible" && (
                <label className="ds-field">
                  <span className="ds-field__label">Base URL</span>
                  <input
                    className="ds-field__input"
                    value={draft.base_url}
                    placeholder="http://localhost:11434/v1"
                    onChange={(e) => update("base_url", e.target.value)}
                  />
                  <span className="ds-field__hint">Ollama, LM Studio or any OpenAI-compatible server.</span>
                </label>
              )}

              <label className="ds-field">
                <span className="ds-field__label">Temperature</span>
                <input
                  className="ds-field__input"
                  type="number"
                  min={0}
                  max={2}
                  step={0.1}
                  value={draft.temperature}
                  onChange={(e) => update("temperature", Number(e.target.value))}
                  style={{ fontVariantNumeric: "tabular-nums", textAlign: "right" }}
                />
              </label>

              <label className="ds-field">
                <span className="ds-field__label">Max output tokens</span>
                <input
                  className="ds-field__input"
                  type="number"
                  min={1}
                  max={8192}
                  step={1}
                  value={draft.max_tokens}
                  onChange={(e) => update("max_tokens", Number(e.target.value))}
                  style={{ fontVariantNumeric: "tabular-nums", textAlign: "right" }}
                />
              </label>

              <label className="ds-field">
                <span className="ds-field__label">Daily spend cap (USD)</span>
                <input
                  className="ds-field__input"
                  type="number"
                  min={0}
                  max={1000}
                  step={0.5}
                  value={draft.daily_cap_usd}
                  onChange={(e) => update("daily_cap_usd", Number(e.target.value))}
                  style={{ fontVariantNumeric: "tabular-nums", textAlign: "right" }}
                />
                <span className="ds-field__hint">An environment value (SHOWME_LLM_DAILY_USD) overrides this.</span>
              </label>
            </div>

            <label className="ds-field">
              <span className="ds-field__label">Extra system instructions</span>
              <textarea
                className="ds-field__input llm-form__prompt"
                rows={3}
                maxLength={2000}
                value={draft.system_prompt}
                placeholder="Optional. Appended to the planner's built-in instructions."
                onChange={(e) => update("system_prompt", e.target.value)}
              />
            </label>

            <div className="llm-form__actions">
              <button type="submit" className="btn btn--accent u-btn-mini" disabled={!dirty || saving}>
                {saving ? "Saving…" : "Save settings"}
              </button>
              <button type="button" className="btn btn--ghost u-btn-mini" onClick={onTest} disabled={testing}>
                {testing ? "Testing…" : "Test connection"}
              </button>
              {dirty && <span className="u-text-11 u-text-mute">Unsaved changes</span>}
            </div>

            {saveError && (
              <div role="alert" className="about-llm-error">
                {saveError}
              </div>
            )}

            {testResult && (
              <div role="status" className={`llm-test ${testResult.ok ? "llm-test--ok" : "llm-test--fail"}`}>
                {testResult.ok
                  ? `Connected · ${testResult.latency_ms} ms · ${testResult.model ?? draft.model}`
                  : `Failed${testResult.latency_ms != null ? ` after ${testResult.latency_ms} ms` : ""}: ${testResult.message ?? testResult.error ?? "unknown error"}`}
              </div>
            )}
          </form>
        )}

        <LlmCostLedger />
      </CardBody>
    </Card>
  );
}

/** Today's planner spend, cap and recent calls (polled while the pane is visible). */
function LlmCostLedger() {
  const port = useAppStore((s) => s.sidecarPort);
  const [data, setData] = useState<LlmCost | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const visible = usePaneIsVisible();

  useEffect(() => {
    if (!port || !visible) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout>;
    // 2026-05-11 hotfix: route through sidecarFetch so the auth token gets
    // attached automatically — bypassing it would 401 against the live
    // signed build's auth middleware.
    const poll = async () => {
      setLoading(true);
      try {
        const result = await sidecarFetch<LlmCost>("/api/llm/cost");
        if (!cancelled) {
          setData(result);
          setError(null);
        }
      } catch (err) {
        if (!cancelled) setError(String(err));
      } finally {
        if (!cancelled) {
          setLoading(false);
          timer = setTimeout(() => void poll(), 5_000);
        }
      }
    };
    void poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [port, visible]);

  return (
    <div className="u-mt-12">
      <div className="about-llm-section-head">Planner spend today</div>

      {loading && !data && (
        <div role="status" aria-live="polite" className="u-text-11 u-text-mute">
          Loading cost ledger…
        </div>
      )}

      {error && (
        <div role="alert" className="about-llm-error">
          {error}
        </div>
      )}

      {data && (
        <>
          <div className="about-llm-stat-grid">
            <SummaryStat label="today $" value={`$${data.today_usd.toFixed(4)}`} />
            <SummaryStat label="remaining" value={`$${data.remaining_usd.toFixed(4)}`} />
            <SummaryStat label="cap" value={`$${data.cap_usd.toFixed(2)}`} />
            <SummaryStat label="entries" value={data.entries.length} />
            <SummaryStat label="state" value={data.exhausted ? "capped" : "open"} />
            <SummaryStat label="providers" value={data.providers.length || "fallback only"} />
          </div>
          {data.entries.length > 0 && (
            <div className="u-mt-12">
              <div className="about-llm-section-head">Recent calls (last 50)</div>
              <div className="about-llm-calls">
                {data.entries
                  .slice()
                  .reverse()
                  .map((e, i) => (
                    <div
                      key={i}
                      className={`about-llm-call${i === data.entries.length - 1 ? " about-llm-call--last" : ""}`}
                    >
                      <span>{e.ts.slice(0, 19).replace("T", " ")}</span>
                      <span className="u-text-accent">
                        {e.provider} · {e.model}
                      </span>
                      <span>{e.input_tokens}↓</span>
                      <span>{e.output_tokens}↑</span>
                      <span className={e.usd >= 0.01 ? "u-text-warn" : "u-text-primary"}>
                        ${e.usd.toFixed(5)}
                      </span>
                    </div>
                  ))}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
