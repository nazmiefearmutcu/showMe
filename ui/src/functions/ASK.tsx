/**
 * ASK — ASKB-style natural-language query pane.
 *
 * Routes the query to the sidecar's `/api/ask` endpoint, renders the
 * planner's intent + rationale, the deterministic narrative, and the
 * Viz Agent's pane hint. Clicking "Open" on the hint pushes the suggested
 * pane (DES / FA / GP / PORT / SCAN) into the focused leaf.
 *
 * Layout: chat-led — header strip, conversation thread (user bubble right,
 * agent bubble left with reasoning trace expandable), suggestion chips,
 * and a sticky composer at the bottom.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import {
  Card,
  CardBody,
  CardHeader,
  Empty,
  Markdown,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  StatusDivider,
  StatusSection,
  Tabs,
} from "@/design-system";
import {
  ask,
  clearAskTurns,
  createAskSession,
  deleteAskSession,
  deleteLastAskTurn,
  getAskSession,
  listAskSessions,
  renameAskSession,
  saveAskTurnPlan,
  type AskEvidence,
  type AskFanoutBranch,
  type AskHighlight,
  type AskHistoryTurn,
  type AskResponse,
  type AskSessionSummary,
  type AskStoredMessage,
} from "@/lib/ask";
import {
  envelopeToResponse,
  formatElapsedMs as formatMs,
  storedTurnToResponse,
  streamAsk,
  type AskTraceCall,
} from "@/lib/ask-stream";
import {
  downloadText,
  copyText,
  exportFileName,
  messageMarkdown,
  sessionMarkdown,
} from "@/lib/ask-markdown";
import {
  appendPlanRun,
  planRunFromSteps,
  planStateFromMessages,
  PLAN_SAVE_DEBOUNCE_MS,
  runPlanSteps,
  storedTurnNumber,
  sidecarPlanRunner,
  unsavedPlanNotice,
  stepsFromCalls,
  type PlanRun,
  type PlanStep,
} from "@/lib/ask-plan";
import { ASKSessionsSidebar } from "./ASK-sessions";
import { ASKPlanCard } from "./ASK-plan";
import { ASKActivityTrace } from "./ASK-trace";
import { AttachmentBar, type AttachedFile } from "./ask-extras/AttachmentBar";
import { DictateButton } from "./ask-extras/DictateButton";
import { PromptOptimizer } from "./ask-extras/PromptOptimizer";
import { LlmStatusPill } from "./ask-extras/LlmStatusPill";
import { RunHistory } from "./ask-extras/RunHistory";
import { AskTasks } from "./ask-extras/AskTasks";
import { WorkflowsView } from "./agent-studio/WorkflowsView";
import { ScheduledQueriesPanel } from "./agent-studio/SchedulesView";
import { createAskTask } from "@/lib/ask-tasks";
import { ToolCatalog } from "./ask-extras/ToolCatalog";
import { guardText } from "@/lib/ai-extras-api";
import { composeQuery } from "@/lib/ask-attach";
import { appendDictation } from "@/lib/ask-dictation";
import { usePersistentOption } from "./function-control-state";
import { useAbortableFetch } from "@/lib/useAbortableFetch";
import {
  isDictationSupported,
  isSpeechOutputSupported,
  plainTextForSpeech,
  readSpokenRepliesPref,
  speakText,
  startDictation,
  stopSpeaking,
  writeSpokenRepliesPref,
  type DictationHandle,
} from "@/lib/voice";
import { useWorkspace } from "@/lib/workspace";
import { navigate } from "@/lib/router";
import { formatCurrency } from "@/lib/format";
import { sidecarFetch } from "@/lib/sidecar";
import { addStudioMemory } from "@/lib/agent-studio";
import type { FunctionPaneProps } from "./registry-types";

/** Views under the status strip: the chat, the tool catalogue, background tasks, workflows and the run history. */
type AskView = "chat" | "tools" | "tasks" | "workflows" | "schedules" | "history";

const SUGGESTION_CHIPS = [
  "What's driving NVDA today?",
  "Compare AAPL vs MSFT",
  "Earnings risk this week",
  "Find me crypto opportunities",
  "Show my portfolio",
  "Open FA on MSFT",
];

/**
 * Session thread (G4 OPP wave) — the Q/A pairs live in sessionStorage so a
 * pane remount within the same session restores the conversation, while an
 * app restart starts clean ("persist per session only"). Bounded so a long
 * session cannot grow the replayed payload without limit.
 */
const THREAD_STORAGE_KEY = "showme.ask.thread.v1";
const COST_STORAGE_KEY = "showme.ask.cost.v1";
// The open saved conversation, so a pane remount reopens it and its plan edits stay saved to it.
const ACTIVE_SESSION_STORAGE_KEY = "showme.ask.activeSession.v1";
const MAX_PERSISTED_TURNS = 8;
const MAX_HISTORY_TURNS = 6;

interface ChatTurn {
  id: string;
  role: "user" | "agent";
  query?: string;
  result?: AskResponse;
  /** Per-call trace from the streamed/stored envelope (code, params, status, rows...). */
  trace?: AskTraceCall[];
  error?: string;
  ts: number;
}

/** The user query an answer should be regenerated from: the last answered turn's question. */
function findRegenerateTarget(turns: ChatTurn[]): { query: string; keepIndex: number } | null {
  let agentIndex = -1;
  for (let i = turns.length - 1; i >= 0; i--) {
    if (turns[i].role === "agent") {
      agentIndex = i;
      break;
    }
  }
  if (agentIndex < 0) return null;
  for (let i = agentIndex - 1; i >= 0; i--) {
    const turn = turns[i];
    if (turn.role === "user" && turn.query) return { query: turn.query, keepIndex: i };
  }
  return null;
}

/** Trailing user/agent pairs sent as multi-turn history (bounded like the pane's own thread). */
function historyOfTurns(turns: ChatTurn[]): AskHistoryTurn[] {
  const out: AskHistoryTurn[] = [];
  for (const turn of turns) {
    if (turn.role === "user" && turn.query) out.push({ role: "user", content: turn.query });
    else if (turn.role === "agent" && turn.result?.narrative) {
      out.push({ role: "agent", content: turn.result.narrative });
    }
  }
  return out.slice(-MAX_HISTORY_TURNS);
}

/** Rebuilds a conversation thread from the stored messages of a saved session. */
function threadFromStored(messages: AskStoredMessage[]): ChatTurn[] {
  const turns: ChatTurn[] = [];
  let lastQuery = "";
  for (const m of messages) {
    const ts = Date.parse(m.created_at) || 0;
    if (m.role === "user") {
      lastQuery = m.content;
      turns.push({ id: `u-${m.id}`, role: "user", query: m.content, ts });
      continue;
    }
    const stored = m.trace && Array.isArray(m.trace.calls) ? (m.trace.calls as AskTraceCall[]) : [];
    turns.push({
      id: `a-${m.id}`,
      role: "agent",
      result: storedTurnToResponse(m, lastQuery),
      trace: stored,
      ts,
    });
  }
  return turns;
}

/** Markdown for one answer turn, built from the same fields the card shows. */
function answerMarkdown(turn: ChatTurn): string {
  const r = turn.result;
  if (!r) return "";
  const calls: AskTraceCall[] =
    turn.trace && turn.trace.length > 0
      ? turn.trace
      : (r.search.evidence ?? []).map((e) => ({
          code: e.code ?? null,
          status: e.status,
          rows: typeof e.rows === "number" ? e.rows : null,
          elapsed_ms: typeof e.elapsed_ms === "number" ? e.elapsed_ms : null,
          sources: e.sources ?? [],
          data_mode: e.data_mode ?? null,
        }));
  return messageMarkdown({
    id: 0,
    role: "assistant",
    content: r.narrative,
    trace: { calls },
    meta: {
      method: r.plan_method ?? "deterministic",
      cost_usd: typeof r.cost_usd === "number" ? r.cost_usd : null,
    },
    created_at: "",
  });
}

/** Structural check for a rehydrated turn — a corrupted blob is dropped. */
function isChatTurn(value: unknown): value is ChatTurn {
  if (!value || typeof value !== "object") return false;
  const turn = value as Record<string, unknown>;
  if (typeof turn.id !== "string" || typeof turn.ts !== "number") return false;
  if (turn.role === "user") return typeof turn.query === "string" && turn.query.length > 0;
  if (turn.role === "agent") {
    if (typeof turn.error === "string") return true;
    const result = turn.result as AskResponse | undefined;
    return Boolean(
      result &&
        typeof result === "object" &&
        Array.isArray(result.phases) &&
        result.search &&
        typeof result.search === "object",
    );
  }
  return false;
}

function loadSessionThread(): ChatTurn[] {
  if (typeof sessionStorage === "undefined") return [];
  try {
    const raw = sessionStorage.getItem(THREAD_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isChatTurn).slice(-MAX_PERSISTED_TURNS);
  } catch {
    return [];
  }
}

function loadActiveSessionId(): string | null {
  if (typeof sessionStorage === "undefined") return null;
  try {
    const raw = sessionStorage.getItem(ACTIVE_SESSION_STORAGE_KEY);
    return raw && raw.length <= 128 ? raw : null;
  } catch {
    return null;
  }
}

function loadSessionCost(): number {
  if (typeof sessionStorage === "undefined") return 0;
  try {
    const raw = sessionStorage.getItem(COST_STORAGE_KEY);
    if (raw == null || raw.trim() === "") return 0;
    const value = Number(raw);
    return Number.isFinite(value) && value >= 0 ? value : 0;
  } catch {
    return 0;
  }
}

/**
 * Real LLM budget ledger shape served by GET /api/llm/cost (backend
 * server_routes/state.py:45-62). The pane's cost meter used to hardcode a
 * $1.00 cap and only count THIS session's asks, so it could disagree with the
 * env-overridable real cap and ignore spend from other callers (audit A8 M).
 */
interface LlmCostLedger {
  today_usd: number;
  cap_usd: number;
  remaining_usd: number;
  exhausted: boolean;
}

// HONESTY: the answer (narrative + highlights) is composed DETERMINISTICALLY
// from real function outputs — it is NOT AI-written. Only the PLAN step may
// call an LLM (and only a small Haiku/4o-mini model, gated on API keys + a
// daily cap). When no LLM is used the plan is rule-based and costs $0.00.
const DETERMINISTIC_PLAN_LABEL = "rule-based plan";
const ANSWER_DISCLOSURE =
  "The answer (summary + highlights) is compiled DETERMINISTICALLY from " +
  "real function outputs \u2014 it is not AI-written. Only the PLAN step may " +
  "use an LLM, and only if API keys and the daily budget allow.";

/** Honest model label for the header/status pills. */
function modelLabel(result: AskResponse | null): string {
  // Planner provenance: the model only counts when the planner itself was the LLM.
  const planMethod = result?.plan_method ?? (result?.was_llm_called ? "llm" : "deterministic");
  if (result && planMethod === "llm" && result.model_used) return result.model_used;
  return DETERMINISTIC_PLAN_LABEL;
}

export function ASKPane({ code }: FunctionPaneProps) {
  const [draft, setDraft] = useState("");
  const [running, setRunning] = useState(false);
  // Session thread: hydrated from sessionStorage so switching panes and back
  // keeps the conversation for this session only (never across restarts).
  const [thread, setThread] = useState<ChatTurn[]>(loadSessionThread);
  const [costSpentUsd, setCostSpentUsd] = useState<number>(loadSessionCost);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const setFocusedTarget = useWorkspace((s) => s.setFocusedTarget);
  const threadRef = useRef<HTMLDivElement>(null);
  // Bundle D / ABORT-01. Aborts the in-flight `ask()` if the user navigates
  // away or fires another query before the previous one resolves.
  const askFetch = useAbortableFetch();

  // Persist the (bounded) thread per session. Storage is a convenience: a
  // quota/blocked write must never break the ask flow.
  useEffect(() => {
    if (typeof sessionStorage === "undefined") return;
    try {
      sessionStorage.setItem(
        THREAD_STORAGE_KEY,
        JSON.stringify(thread.slice(-MAX_PERSISTED_TURNS)),
      );
    } catch {
      /* session storage unavailable — the in-memory thread still works */
    }
  }, [thread]);

  // The session cost total survives a pane remount alongside the thread, so
  // the restored footers/pills cannot disagree with the restored turns.
  useEffect(() => {
    if (typeof sessionStorage === "undefined") return;
    try {
      sessionStorage.setItem(COST_STORAGE_KEY, String(costSpentUsd));
    } catch {
      /* session storage unavailable — the in-memory total still works */
    }
  }, [costSpentUsd]);

  // Audit A8 M: the cost pill reads the REAL daily ledger (all callers, real
  // env cap). When the ledger route is unreachable the pane degrades to an
  // explicitly-labelled session-only cost — never a fabricated cap.
  const [llmCost, setLlmCost] = useState<LlmCostLedger | null>(null);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const reloadLlmCost = useCallback(async () => {
    try {
      const ledger = await sidecarFetch<LlmCostLedger>("/api/llm/cost");
      if (mountedRef.current) setLlmCost(ledger);
    } catch {
      if (mountedRef.current) setLlmCost(null);
    }
  }, []);
  useEffect(() => {
    void reloadLlmCost();
  }, [reloadLlmCost]);

  // ── Saved conversations (backend store). Without an active session the pane
  // keeps the existing per-session thread and calls /api/ask, unchanged.
  const [sessions, setSessions] = useState<AskSessionSummary[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(true);
  const [sessionsError, setSessionsError] = useState<string | null>(null);
  const [sessionQuery, setSessionQuery] = useState("");
  const [activeSessionId, setActiveSessionId] = useState<string | null>(loadActiveSessionId);
  const [renameRequest, setRenameRequest] = useState<{ id: string; nonce: number } | null>(null);
  const [streamingText, setStreamingText] = useState("");
  // Calls of the answer in progress (running and completed), shown live in the Activity card.
  const [liveCalls, setLiveCalls] = useState<AskTraceCall[]>([]);
  // The question whose activity is streaming, so a slow call can be run as a background task.
  const [liveQuery, setLiveQuery] = useState("");
  const [streamMode, setStreamMode] = useState<"lite" | "deep">("lite");
  const [planByTurn, setPlanByTurn] = useState<Record<string, PlanStep[]>>({});
  const [planRunsByTurn, setPlanRunsByTurn] = useState<Record<string, PlanRun[]>>({});
  const [planRunningTurn, setPlanRunningTurn] = useState<string | null>(null);
  // Mirrors of the plan state for the debounced save, which fires after a render.
  const planByTurnRef = useRef(planByTurn);
  planByTurnRef.current = planByTurn;
  const planRunsRef = useRef(planRunsByTurn);
  planRunsRef.current = planRunsByTurn;
  // Edits waiting for their debounced save, per turn, with the conversation they belong to.
  const pendingPlanSavesRef = useRef<Record<string, { sessionId: string; timer: number }>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [view, setView] = useState<AskView>("chat");
  const [attached, setAttached] = useState<AttachedFile[]>([]);
  const [optimizerOpen, setOptimizerOpen] = useState(false);
  // Compliance preset: on by default, matching the backend default. When on, personalised-advice
  // questions are declined before sending and by the stream route; off lets them run and is recorded in the trace.
  const [compliance, setCompliance] = usePersistentOption(
    "showme.ask.compliance",
    ["off", "on"] as const,
    "on",
  );
  const planAbortRef = useRef<AbortController | null>(null);

  // Keep the open conversation id across a pane remount (sessionStorage; never across restarts).
  useEffect(() => {
    if (typeof sessionStorage === "undefined") return;
    try {
      if (activeSessionId) sessionStorage.setItem(ACTIVE_SESSION_STORAGE_KEY, activeSessionId);
      else sessionStorage.removeItem(ACTIVE_SESSION_STORAGE_KEY);
    } catch {
      /* storage unavailable: the conversation simply is not reopened after a remount */
    }
  }, [activeSessionId]);

  // Reopen the conversation that was open before a remount: its stored turns and plan
  // (steps and run history) come back, so further plan edits are saved to it again.
  useEffect(() => {
    const sid = loadActiveSessionId();
    if (!sid) return;
    let cancelled = false;
    getAskSession(sid)
      .then((detail) => {
        if (cancelled || !mountedRef.current) return;
        const hydrated = planStateFromMessages(detail.messages);
        setActiveSessionId(detail.id);
        setThread(threadFromStored(detail.messages));
        setPlanByTurn(hydrated.steps);
        setPlanRunsByTurn(hydrated.runs);
      })
      .catch((err: unknown) => {
        if (cancelled || !mountedRef.current) return;
        // Deleted or unreachable: forget the link, so a stale id is not reused.
        setActiveSessionId(null);
        setNotice(`The saved conversation could not be reopened: ${err instanceof Error ? err.message : String(err)}`);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Saves a stored answer's plan (steps + run history). Answers without a stored
  // id stay in memory only, as before.
  const savePlanNow = useCallback((sessionId: string, turnId: string, steps: PlanStep[], runs: PlanRun[]) => {
    const pending = pendingPlanSavesRef.current[turnId];
    if (pending) {
      window.clearTimeout(pending.timer);
      delete pendingPlanSavesRef.current[turnId];
    }
    const turnNumber = storedTurnNumber(turnId);
    if (turnNumber === null) return;
    saveAskTurnPlan(sessionId, turnNumber, { steps, runs }).catch((err: unknown) => {
      if (mountedRef.current) {
        setNotice(`Plan changes were not saved: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }, []);

  const schedulePlanSave = useCallback((sessionId: string, turnId: string) => {
    const pending = pendingPlanSavesRef.current[turnId];
    if (pending) window.clearTimeout(pending.timer);
    const timer = window.setTimeout(() => {
      delete pendingPlanSavesRef.current[turnId];
      savePlanNow(sessionId, turnId, planByTurnRef.current[turnId] ?? [], planRunsRef.current[turnId] ?? []);
    }, PLAN_SAVE_DEBOUNCE_MS);
    pendingPlanSavesRef.current[turnId] = { sessionId, timer };
  }, [savePlanNow]);

  // A pending edit must not be lost when the pane unmounts: save it now.
  useEffect(() => {
    const pending = pendingPlanSavesRef.current;
    return () => {
      for (const [turnId, entry] of Object.entries(pending)) {
        window.clearTimeout(entry.timer);
        const turnNumber = storedTurnNumber(turnId);
        delete pending[turnId];
        if (turnNumber === null) continue;
        saveAskTurnPlan(entry.sessionId, turnNumber, {
          steps: planByTurnRef.current[turnId] ?? [],
          runs: planRunsRef.current[turnId] ?? [],
        }).catch(() => undefined);
      }
    };
  }, []);

  const refreshSessions = useCallback(async () => {
    try {
      const list = await listAskSessions(sessionQuery);
      if (mountedRef.current) {
        setSessions(list.sessions);
        setSessionsError(null);
      }
    } catch (err) {
      if (mountedRef.current) setSessionsError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setSessionsLoading(false);
    }
  }, [sessionQuery]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void refreshSessions();
    }, sessionQuery ? 250 : 0);
    return () => window.clearTimeout(timer);
  }, [refreshSessions, sessionQuery]);

  useEffect(() => {
    return () => planAbortRef.current?.abort();
  }, []);

  const newSession = async () => {
    if (running) return;
    try {
      const created = await createAskSession();
      if (!mountedRef.current) return;
      setActiveSessionId(created.id);
      setThread([]);
      setPlanByTurn({});
      setPlanRunsByTurn({});
      setNotice(null);
      void refreshSessions();
    } catch (err) {
      if (mountedRef.current) {
        setNotice(`Could not start a conversation: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };

  const selectSession = async (id: string) => {
    if (running) return;
    try {
      const detail = await getAskSession(id);
      if (!mountedRef.current) return;
      // Pending edits of the conversation being left are saved before switching.
      for (const [turnId, entry] of Object.entries(pendingPlanSavesRef.current)) {
        savePlanNow(entry.sessionId, turnId, planByTurnRef.current[turnId] ?? [], planRunsRef.current[turnId] ?? []);
      }
      setActiveSessionId(detail.id);
      setThread(threadFromStored(detail.messages));
      const hydrated = planStateFromMessages(detail.messages);
      setPlanByTurn(hydrated.steps);
      setPlanRunsByTurn(hydrated.runs);
      setDraft("");
      setNotice(null);
    } catch (err) {
      if (mountedRef.current) {
        setNotice(`Could not open that conversation: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };

  const renameSession = async (id: string, title: string) => {
    try {
      await renameAskSession(id, title);
      if (mountedRef.current) void refreshSessions();
    } catch (err) {
      if (mountedRef.current) {
        setNotice(`Rename failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };

  const deleteSession = async (id: string) => {
    // A streamed answer is still writing into the open conversation; deleting
    // it now would orphan that turn. Stop the question first.
    if (running && id === activeSessionId) {
      setNotice("Stop the running question before deleting this conversation.");
      return;
    }
    try {
      await deleteAskSession(id);
      if (!mountedRef.current) return;
      if (id === activeSessionId) {
        setActiveSessionId(null);
        setThread([]);
        setPlanByTurn({});
        setPlanRunsByTurn({});
        for (const [turnId, entry] of Object.entries(pendingPlanSavesRef.current)) {
          if (entry.sessionId === id) {
            window.clearTimeout(entry.timer);
            delete pendingPlanSavesRef.current[turnId];
          }
        }
      }
      void refreshSessions();
    } catch (err) {
      if (mountedRef.current) {
        setNotice(`Delete failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };

  const exportSession = async (id: string) => {
    try {
      const detail = await getAskSession(id);
      const ok = downloadText(exportFileName(detail.title), sessionMarkdown(detail, new Date()));
      if (mountedRef.current) {
        setNotice(ok ? `Exported “${detail.title}” as Markdown` : "Export is not available in this environment");
      }
    } catch (err) {
      if (mountedRef.current) {
        setNotice(`Export failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };

  // Saves an answer to agent memory only when the user asks (never automatic). The entry is
  // a short note: the question and the start of the answer. It stays editable in Agents > Memory.
  const rememberAnswer = async (turn: ChatTurn) => {
    const idx = thread.findIndex((t) => t.id === turn.id);
    const question = thread.slice(0, Math.max(0, idx)).reverse().find((t) => t.role === "user")?.query ?? "";
    const answer = (turn.result?.narrative ?? "").replace(/\s+/g, " ").trim();
    const text = [question.trim() && `Q: ${question.replace(/\s+/g, " ").trim()}`, answer]
      .filter(Boolean)
      .join(" — ")
      .slice(0, 500);
    if (!text) {
      setNotice("This answer has no text to remember.");
      return;
    }
    try {
      await addStudioMemory("note", text, "ask");
      if (mountedRef.current) setNotice("Answer saved to agent memory. Edit or delete it under Agents > Memory.");
    } catch (err) {
      if (mountedRef.current) {
        setNotice(`Could not save to agent memory: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };

  const copyAnswer = async (turn: ChatTurn) => {
    const ok = await copyText(answerMarkdown(turn));
    if (mountedRef.current) {
      setNotice(ok ? "Answer copied as Markdown" : "Copy was blocked: select the text and copy it instead");
    }
  };

  // Auto-scroll to bottom when thread grows
  useEffect(() => {
    const el = threadRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [thread.length, running]);

  // Multi-turn history payload (G4 OPP wave): the trailing user/agent pairs,
  // bounded — the backend sanitizes and caps again. The current question is
  // not included (this closure predates the user turn being appended).
  const historyForRequest = useCallback((): AskHistoryTurn[] => {
    const turns: AskHistoryTurn[] = [];
    for (const turn of thread) {
      if (turn.role === "user" && turn.query) {
        turns.push({ role: "user", content: turn.query });
      } else if (turn.role === "agent" && turn.result?.narrative) {
        turns.push({ role: "agent", content: turn.result.narrative });
      }
    }
    return turns.slice(-MAX_HISTORY_TURNS);
  }, [thread]);

  /**
   * Creates the conversation an ask runs in when none is open, so the answer, its plan and
   * the run history reach the conversation store. Returns null when that fails; the ask then
   * runs unsaved and the pane says so.
   */
  const openConversationFor = async (q: string): Promise<string | null> => {
    try {
      const created = await createAskSession(q);
      if (!mountedRef.current) return null;
      setActiveSessionId(created.id);
      return created.id;
    } catch (err) {
      if (mountedRef.current) {
        setNotice(`This answer is not saved to a conversation: ${err instanceof Error ? err.message : String(err)}`);
      }
      return null;
    }
  };

  /** Starts the streaming question as a background task and opens the Tasks tab; the foreground answer keeps running. */
  const moveLiveToBackground = async () => {
    const q = liveQuery.trim();
    if (!q) return;
    try {
      await createAskTask(q, streamMode, activeSessionId);
      setView("tasks");
    } catch (err) {
      setNotice(`Could not start a background task: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  // One answer. With an active saved session the answer streams over
  // /api/ask/stream (the backend stores the turn); otherwise the existing
  // one-shot /api/ask call runs, unchanged.
  const runAskOnce = async (
    q: string,
    signal: AbortSignal,
    history: AskHistoryTurn[],
    sid: string | null,
  ): Promise<{ response: AskResponse; calls?: AskTraceCall[]; turnId?: number | null }> => {
    if (!sid) {
      return { response: await ask(q, signal, history) };
    }
    setStreamingText("");
    setLiveCalls([]);
    setLiveQuery(q);
    const env = await streamAsk({
      query: q,
      mode: streamMode,
      sessionId: sid,
      history,
      compliance: compliance === "on",
      signal,
      onFrame: (_frame, state) => {
        if (!mountedRef.current) return;
        setStreamingText(state.text);
        setLiveCalls(state.calls);
      },
    });
    return {
      response: envelopeToResponse(env, q),
      calls: env.trace?.calls ?? [],
      turnId: env.turn_id ?? null,
    };
  };

  const execute = async (q: string, regenerate: boolean) => {
    // Round 24 MEDIUM 19 — Enter+Enter stale-closure used to spawn two
    // ChatTurns because the second Enter handler captured `running=false`
    // from the closure that fired right before setRunning(true) flushed.
    // Reading the React state inside run() short-circuits cleanly.
    if (running) return;
    if (!q) return;
    let history: AskHistoryTurn[];
    // Only a saved answer has a stored pair to replace. After a failed ask nothing was
    // stored for it, so deleting the newest stored pair would remove an unrelated answer.
    let replaceStored = false;
    if (regenerate) {
      // Regenerate replaces the last answer; the history is the turns before its question.
      const target = findRegenerateTarget(thread);
      if (!target) return;
      const lastAgent = [...thread].reverse().find((turn) => turn.role === "agent");
      replaceStored = Boolean(lastAgent?.result);
      history = historyOfTurns(thread.slice(0, target.keepIndex));
      setThread((prev) => prev.slice(0, target.keepIndex + 1));
    } else {
      history = historyForRequest();
      const userTurn: ChatTurn = {
        id: `u-${Date.now()}`,
        role: "user",
        query: q,
        ts: Date.now(),
      };
      setThread((prev) => [...prev, userTurn]);
      setDraft("");
    }
    setRunning(true);
    try {
      // Regenerate replaces the stored answer instead of appending a duplicate pair.
      if (replaceStored && activeSessionId) {
        try {
          await deleteLastAskTurn(activeSessionId);
        } catch (err) {
          if (mountedRef.current) {
            setNotice(`Could not remove the stored answer; it may be kept twice: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
      // Every ask belongs to a conversation (a new one when none is open) so plan edits and runs are stored.
      const sid = activeSessionId ?? (regenerate ? null : await openConversationFor(q));
      const outcome = await askFetch.run((signal) => runAskOnce(q, signal, history, sid));
      const r = outcome.response;
      if (!askFetch.isMounted()) return;
      const agentTurn: ChatTurn = {
        // A saved answer takes its stored id, so its plan edits can be addressed.
        // Unsaved answers use an "n-" id so they never look like a stored "a-<id>" turn.
        id: outcome.turnId != null ? `a-${outcome.turnId}` : `n-${Date.now()}`,
        role: "agent",
        result: r,
        trace: outcome.calls,
        ts: Date.now(),
      };
      setThread((prev) => [...prev, agentTurn]);
      // HONEST cost: the REAL ledger delta the backend measured for this ask.
      // On the deterministic (rule-based) path this is genuinely $0.00 — no
      // fake minimum. We accumulate it for the session-total pill.
      const incr = Number.isFinite(r.cost_usd) ? Number(r.cost_usd) : 0;
      setCostSpentUsd((prev) => prev + Math.max(0, incr));
      // Refresh the real ledger after every completed ask.
      void reloadLlmCost();
      if (sid) void refreshSessions();
    } catch (err) {
      if (!askFetch.isMounted()) return;
      // Don't surface AbortError as a chat-bubble error — the user already
      // saw the unmount or fired another query.
      if (err instanceof DOMException && err.name === "AbortError") return;
      const message = err instanceof Error ? err.message : String(err);
      setThread((prev) => [
        ...prev,
        {
          id: `e-${Date.now()}`,
          role: "agent",
          error: message,
          ts: Date.now(),
        },
      ]);
    } finally {
      if (askFetch.isMounted()) {
        setRunning(false);
        setStreamingText("");
        setLiveCalls([]);
      }
    }
  };

  // Guarded send: with the compliance preset on, advice-seeking questions are
  // declined here, and a guard that cannot run fails closed (nothing is sent).
  // Attachments travel as a bounded summary inside the question.
  // Resolves true when the question may be sent. Used by every send path, so
  // regenerate cannot re-send a question the preset would decline.
  const passesCompliance = async (question: string): Promise<boolean> => {
    if (compliance !== "on") return true;
    let decision: Awaited<ReturnType<typeof guardText>> | null = null;
    try {
      decision = await guardText(question, "query");
    } catch {
      decision = null;
    }
    if (!decision) {
      setNotice("The compliance check could not run, so the question was not sent.");
      return false;
    }
    if (decision.advice_request) {
      setNotice(decision.compliance_message ?? "The compliance preset declined this question.");
      return false;
    }
    return true;
  };

  const run = async () => {
    const question = draft.trim();
    if (!question || running) return;
    if (!(await passesCompliance(question))) return;
    const { query, dropped } = composeQuery(
      question,
      attached.map((a) => a.attachment),
    );
    setNotice(
      dropped.length > 0
        ? `Not included, too long for one question: ${dropped.join(", ")}`
        : null,
    );
    setAttached([]);
    void execute(query, false);
  };

  // Clear hides the thread and, for a saved conversation, removes its stored
  // turns too, so reloading the conversation cannot bring the cleared answers back.
  const clearThread = () => {
    if (running) return;
    setThread([]);
    setPlanByTurn({});
    setPlanRunsByTurn({});
    if (!activeSessionId) return;
    const sid = activeSessionId;
    void clearAskTurns(sid)
      .then(() => {
        if (mountedRef.current) void refreshSessions();
      })
      .catch((err: unknown) => {
        if (mountedRef.current) {
          setNotice(`Clear failed to reach the saved conversation: ${err instanceof Error ? err.message : String(err)}`);
        }
      });
  };

  const regenerateLast = () => {
    if (running) return;
    const target = findRegenerateTarget(thread);
    if (!target) return;
    void passesCompliance(target.query).then((ok) => {
      if (ok) void execute(target.query, true);
    });
  };

  const runPlan = async (turnId: string, steps: PlanStep[]) => {
    planAbortRef.current?.abort();
    const controller = new AbortController();
    planAbortRef.current = controller;
    const sessionId = activeSessionId;
    const startedAt = Date.now();
    setPlanRunningTurn(turnId);
    let finalSteps: PlanStep[] = steps;
    try {
      finalSteps = await runPlanSteps(
        steps,
        sidecarPlanRunner,
        (next) => {
          if (mountedRef.current) setPlanByTurn((prev) => ({ ...prev, [turnId]: next }));
        },
        controller.signal,
      );
    } finally {
      if (mountedRef.current) setPlanRunningTurn(null);
    }
    // Every finished run is kept in the history and, for a saved answer, stored at once.
    const run = planRunFromSteps(finalSteps, new Date(startedAt).toISOString(), Math.max(0, Date.now() - startedAt));
    const nextRuns = appendPlanRun(planRunsRef.current[turnId] ?? [], run);
    planRunsRef.current = { ...planRunsRef.current, [turnId]: nextRuns };
    if (mountedRef.current) setPlanRunsByTurn((prev) => ({ ...prev, [turnId]: nextRuns }));
    const unsaved = unsavedPlanNotice(sessionId, turnId);
    if (unsaved) {
      if (mountedRef.current) setNotice(unsaved);
    } else if (sessionId) {
      savePlanNow(sessionId, turnId, finalSteps, nextRuns);
    }
  };

  // U2 — cancel the in-flight ask (Esc or the Stop button). The abortable
  // fetch aborts the request; the run()'s catch swallows the AbortError and
  // finally restores `running`. We also flip running immediately so the
  // composer/Stop affordance updates without waiting for the rejection.
  const cancel = () => {
    if (!running) return;
    askFetch.cancel();
    setRunning(false);
  };

  const onOpenHint = (paneCode: string, symbol?: string) => {
    setFocusedTarget(paneCode, symbol);
    if (symbol) navigate(`/symbol/${symbol}/${paneCode}`);
    else navigate(`/fn/${paneCode}`);
  };

  const toggleExpanded = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const lastResult = useMemo(() => {
    for (let i = thread.length - 1; i >= 0; i--) {
      const turn = thread[i];
      if (turn.role === "agent" && turn.result) return turn.result;
    }
    return null;
  }, [thread]);

  // Voice (lib/voice.ts). The controls render only where the browser has the API.
  const dictationOk = useMemo(() => isDictationSupported(), []);
  const speechOk = useMemo(() => isSpeechOutputSupported(), []);
  const [listening, setListening] = useState(false);
  const [voiceNote, setVoiceNote] = useState<string | null>(null);
  const [spokenReplies, setSpokenReplies] = useState<boolean>(() => readSpokenRepliesPref());
  const dictationRef = useRef<DictationHandle | null>(null);
  // The answer already spoken (or present at mount, so a restored thread is not read aloud).
  const spokenResultRef = useRef(lastResult);

  useEffect(() => {
    return () => {
      dictationRef.current?.stop();
      stopSpeaking();
    };
  }, []);

  // Speak only when a run finishes (running true -> false). Opening or switching
  // to an old thread changes lastResult without a run, so it stays silent.
  const wasRunningRef = useRef(running);
  useEffect(() => {
    const finished = wasRunningRef.current && !running;
    wasRunningRef.current = running;
    if (!finished || lastResult === spokenResultRef.current) return;
    spokenResultRef.current = lastResult;
    if (!spokenReplies || !lastResult?.narrative) return;
    speakText(plainTextForSpeech(lastResult.narrative));
  }, [running, lastResult, spokenReplies]);

  const toggleDictation = () => {
    if (listening) {
      dictationRef.current?.stop();
      return;
    }
    setVoiceNote(null);
    setListening(true);
    const handle = startDictation({
      onFinal: (text) =>
        setDraft((prev) => (prev.trim() ? `${prev.trimEnd()} ${text}` : text)),
      onError: (message) => setVoiceNote(message),
      onEnd: () => {
        setListening(false);
        dictationRef.current = null;
      },
    });
    if (handle) {
      dictationRef.current = handle;
    } else {
      setListening(false);
      setVoiceNote("Dictation is not available in this browser.");
    }
  };

  const toggleSpokenReplies = () => {
    const next = !spokenReplies;
    setSpokenReplies(next);
    writeSpokenRepliesPref(next);
    if (!next) stopSpeaking();
  };

  // Compact thread strip source: previous questions only (the answers live in
  // the thread bubbles below). Clicking a chip drops the query back into the
  // composer for reuse/edit.
  const userTurns = useMemo(
    () => thread.filter((t) => t.role === "user" && t.query),
    [thread],
  );
  const recentUserTurns = userTurns.slice(-MAX_HISTORY_TURNS);

  const ledgerPct =
    llmCost && llmCost.cap_usd > 0
      ? Math.min(100, (llmCost.today_usd / llmCost.cap_usd) * 100)
      : 0;
  const costTone = llmCost
    ? llmCost.exhausted || ledgerPct >= 90
      ? "negative"
      : ledgerPct >= 60
        ? "warn"
        : "positive"
    : "muted";

  const isEmpty = thread.length === 0;

  const lastAgentId = useMemo(() => {
    for (let i = thread.length - 1; i >= 0; i--) {
      if (thread[i].role === "agent") return thread[i].id;
    }
    return null;
  }, [thread]);

  // Keyboard: Ctrl/⌘+N new conversation, Ctrl/⌘+L clear thread, Ctrl/⌘+R regenerate
  // last answer, F2 rename the open conversation. Ctrl/⌘+Enter and Esc stay on the textarea.
  const onPaneKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!(e.ctrlKey || e.metaKey)) {
      if (e.key === "F2" && activeSessionId) {
        e.preventDefault();
        setRenameRequest({ id: activeSessionId, nonce: Date.now() });
      }
      return;
    }
    const key = e.key.toLowerCase();
    if (key === "n") {
      e.preventDefault();
      void newSession();
    } else if (key === "l") {
      e.preventDefault();
      clearThread();
    } else if (key === "r") {
      e.preventDefault();
      regenerateLast();
    }
  };

  return (
    <div className="u-pane-host--bb" onKeyDown={onPaneKeyDown}>
      <Pane>
        <PaneHeader
          code={code}
          title="Ask"
          subtitle={
            lastResult
              ? lastResult.plan.intent
              : "Plan · Search · Compile (deterministic) · Visualize"
          }
          trailing={
            <div style={headerTrailing}>
              <LlmStatusPill />
              <Pill
                tone={lastResult?.was_llm_called ? "accent" : "muted"}
                variant="soft"
                withDot={false}
              >
                {modelLabel(lastResult)}
              </Pill>
              {llmCost ? (
                <Pill
                  tone={costTone}
                  variant="soft"
                  withDot={false}
                  aria-label={`LLM spend today ${formatCurrency(llmCost.today_usd, {
                    fractionDigits: 4,
                  })} of ${formatCurrency(llmCost.cap_usd, { fractionDigits: 2 })} daily cap`}
                >
                  {formatCurrency(llmCost.today_usd, { fractionDigits: 4 })} /{" "}
                  {formatCurrency(llmCost.cap_usd, { fractionDigits: 2 })}
                </Pill>
              ) : (
                <Pill
                  tone="muted"
                  variant="soft"
                  withDot={false}
                  aria-label="LLM ledger unavailable — showing this session's measured spend"
                >
                  session {formatCurrency(costSpentUsd, { fractionDigits: 4 })}
                </Pill>
              )}
              <Pill
                tone={running ? "warn" : "muted"}
                variant="soft"
                withDot={running}
              >
                {running ? "running" : "ready"}
              </Pill>
            </div>
          }
        />
        {/* Status strip with HONEST model + cost detail */}
        <section style={statusStrip}>
          <StatusSection
            label="PLAN"
            value={modelLabel(lastResult)}
            tone={lastResult?.was_llm_called ? "accent" : "muted"}
            withDot={Boolean(lastResult?.was_llm_called)}
          />
          <StatusDivider />
          <StatusSection
            label="LLM TODAY"
            value={llmCost ? formatCurrency(llmCost.today_usd, { fractionDigits: 4 }) : "—"}
            tone={costTone}
          />
          <StatusDivider />
          <StatusSection
            label="SESSION"
            value={formatCurrency(costSpentUsd, { fractionDigits: 4 })}
            tone="neutral"
          />
          <StatusDivider />
          <StatusSection
            label="CAP"
            value={llmCost ? formatCurrency(llmCost.cap_usd, { fractionDigits: 2 }) : "—"}
            tone="muted"
          />
          <StatusDivider />
          <StatusSection label="TURNS" value={String(thread.filter((t) => t.role === "user").length)} tone="neutral" />
          <StatusDivider />
          <StatusSection
            label="ELAPSED"
            value={lastResult ? formatMs(lastResult.elapsed_ms) : "—"}
            tone="neutral"
          />
        </section>

        <div style={viewTabsRow}>
          <Tabs
            items={[
              { id: "chat", label: "Chat" },
              { id: "tools", label: "Tools" },
              { id: "tasks", label: "Tasks" },
              { id: "workflows", label: "Workflows" },
              { id: "schedules", label: "Schedules" },
              { id: "history", label: "History" },
            ]}
            active={view}
            onChange={(id) => setView(id as AskView)}
            variant="segmented"
            ariaLabel="Ask views"
          />
        </div>
        {view === "chat" ? (
        <div style={bodyRow}>
          <ASKSessionsSidebar
            sessions={sessions}
            loading={sessionsLoading}
            error={sessionsError}
            query={sessionQuery}
            activeId={activeSessionId}
            renameRequest={renameRequest}
            onQueryChange={setSessionQuery}
            onSelect={(id) => void selectSession(id)}
            onNew={() => void newSession()}
            onRename={(id, title) => void renameSession(id, title)}
            onDelete={(id) => void deleteSession(id)}
            onExport={(id) => void exportSession(id)}
          />
          <div style={mainColumn}>
        <PaneBody className="ask-body">
          {/* Conversation thread */}
          <div ref={threadRef} style={threadColumn}>
            {isEmpty ? (
              <EmptyAskState />
            ) : (
              thread.map((turn) => {
                const planCalls = turn.trace ?? [];
                const steps =
                  planByTurn[turn.id] ??
                  stepsFromCalls(
                    planCalls.length > 0
                      ? planCalls
                      : (turn.result?.search.evidence ?? []).map((e) => ({
                          code: e.code ?? null,
                          params: undefined,
                        })),
                  );
                return (
                  <ChatBubble
                    key={turn.id}
                    turn={turn}
                    expanded={expanded.has(turn.id)}
                    onToggle={() => toggleExpanded(turn.id)}
                    onOpen={onOpenHint}
                    onRegenerate={turn.id === lastAgentId && !running ? regenerateLast : undefined}
                    onCopy={() => void copyAnswer(turn)}
                    onRemember={() => void rememberAnswer(turn)}
                    plan={{
                      steps,
                      runs: planRunsByTurn[turn.id] ?? [],
                      running: planRunningTurn === turn.id,
                      onChange: (next) => {
                        setPlanByTurn((prev) => ({ ...prev, [turn.id]: next }));
                        // An edit that cannot reach the store says so; it is never dropped silently.
                        const unsaved = unsavedPlanNotice(activeSessionId, turn.id);
                        if (unsaved) setNotice(unsaved);
                        else if (activeSessionId) schedulePlanSave(activeSessionId, turn.id);
                      },
                      onRun: () => void runPlan(turn.id, steps),
                    }}
                  />
                );
              })
            )}
            {running && streamingText ? (
              <div style={agentRow}>
                <div style={agentBubble}>
                  <p style={agentNarrative}>{streamingText}</p>
                  <span className="u-text-mute" style={provisionalNote}>
                    Streaming · provisional until the answer is complete
                  </span>
                </div>
              </div>
            ) : null}
            {running && !streamingText ? <ThinkingBubble /> : null}
            {running && liveCalls.length > 0 ? (
              <Card variant="elev-2" density="compact">
                <CardHeader trailing={`${liveCalls.length} calls`}>Activity (live)</CardHeader>
                <CardBody>
                  <ASKActivityTrace
                    calls={liveCalls}
                    live
                    onMoveToBackground={() => void moveLiveToBackground()}
                  />
                </CardBody>
              </Card>
            ) : null}
          </div>

          {/* Answer-vs-plan honesty disclosure (F3) */}
          <p style={disclosureRow} data-testid="ask-disclosure">
            {ANSWER_DISCLOSURE}
          </p>

          {/* Compact session thread strip (G4): previous Q/A pairs are in the
              thread above; this strip makes them reusable/clearable and shows
              the strip survives a pane remount within the session. */}
          {userTurns.length > 0 ? (
            <div
              style={historyStrip}
              role="group"
              aria-label="Session thread"
              data-testid="ask-thread-strip"
            >
              <span className="u-text-mute" style={historyStripLabel}>
                SESSION THREAD
              </span>
              {recentUserTurns.map((turn, i) => (
                <button
                  key={turn.id}
                  type="button"
                  style={historyChip}
                  title={`Reuse query: ${turn.query}`}
                  onClick={() => setDraft(turn.query ?? "")}
                  disabled={running}
                >
                  {`Q${userTurns.length - recentUserTurns.length + i + 1} · ${turn.query}`}
                </button>
              ))}
              <span className="u-flex-1" />
              <button
                type="button"
                style={historyClear}
                onClick={clearThread}
                disabled={running}
                aria-label="Clear session thread"
                title="Clear session thread"
              >
                Clear
              </button>
            </div>
          ) : null}

          {/* Suggestion chips above composer — U1: disabled while a query is
              in flight so a click can't silently overwrite the running draft. */}
          <div style={suggestionRow}>
            {SUGGESTION_CHIPS.map((s) => (
              <button
                key={s}
                type="button"
                onClick={() => setDraft(s)}
                style={suggestionChip}
                title={s}
                disabled={running}
              >
                {s}
              </button>
            ))}
          </div>

          {notice ? (
            <p role="status" style={noticeRow} data-testid="ask-notice">
              {notice}
            </p>
          ) : null}

          {optimizerOpen ? (
            <PromptOptimizer
              draft={draft}
              onUse={(text) => setDraft(text)}
              onClose={() => setOptimizerOpen(false)}
            />
          ) : null}
          <AttachmentBar items={attached} onChange={setAttached} disabled={running} />
          {voiceNote ? (
            <p role="status" style={noticeRow} data-testid="ask-voice-note">
              {voiceNote}
            </p>
          ) : null}

          {/* Composer */}
          <form
            style={composer}
            onSubmit={(e) => {
              e.preventDefault();
              if (!running && draft.trim()) void run();
            }}
          >
            {/* A1 — visually-hidden but programmatically bound label. */}
            <label htmlFor="ask-composer-input" className="u-sr-only">
              Type your query
            </label>
            <textarea
              id="ask-composer-input"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  if (!running && draft.trim()) void run();
                } else if (e.key === "Escape" && running) {
                  // U2 — Esc cancels the in-flight query.
                  e.preventDefault();
                  cancel();
                }
              }}
              rows={2}
              spellCheck={false}
              placeholder="Ask anything — DES on AAPL, find crypto opportunities, show my portfolio…"
              style={composerInput}
            />
            <div style={composerActions}>
              <DictateButton
                onText={(spoken) => setDraft((prev) => appendDictation(prev, spoken))}
                disabled={running}
              />
              <button
                type="button"
                className="btn btn--ghost"
                aria-pressed={optimizerOpen}
                onClick={() => setOptimizerOpen((open) => !open)}
                disabled={running || !draft.trim()}
                title="Review the draft and optimise it before you run it"
              >
                Optimise
              </button>
              <button
                type="button"
                className="btn btn--ghost"
                aria-pressed={compliance === "on"}
                onClick={() => setCompliance(compliance === "on" ? "off" : "on")}
                title="Compliance preset: decline questions that ask for personalised investment advice"
              >
                {compliance === "on" ? "Compliance: on" : "Compliance: off"}
              </button>
              {activeSessionId ? (
                <span role="group" aria-label="Answer mode" style={modeGroup}>
                  {(["lite", "deep"] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      aria-pressed={streamMode === m}
                      onClick={() => setStreamMode(m)}
                      disabled={running}
                      style={modeButton(streamMode === m)}
                      title={
                        m === "lite"
                          ? "Lite: deterministic plan, no LLM cost"
                          : "Deep: LLM plan and narration under the daily cap"
                      }
                    >
                      {m === "lite" ? "Lite" : "Deep"}
                    </button>
                  ))}
                </span>
              ) : null}
              {dictationOk ? (
                <button
                  type="button"
                  className="btn btn--ghost"
                  onClick={toggleDictation}
                  disabled={running}
                  aria-pressed={listening}
                  aria-label={listening ? "Stop dictation" : "Dictate query"}
                  title={
                    listening
                      ? "Stop dictation"
                      : "Dictate the query. The browser's speech service may process the audio."
                  }
                  data-testid="ask-dictate"
                  style={composerRun}
                >
                  {listening ? "Listening" : "Mic"}
                </button>
              ) : null}
              {speechOk ? (
                <button
                  type="button"
                  className="btn btn--ghost"
                  onClick={toggleSpokenReplies}
                  aria-pressed={spokenReplies}
                  aria-label="Speak replies"
                  title="Read each new answer aloud with the browser voice"
                  data-testid="ask-speak-toggle"
                  style={composerRun}
                >
                  Speak
                </button>
              ) : null}
              <span className="ask-run-hint">
                <span className="kbd">⌘↵</span> run · <span className="kbd">Esc</span> stop
              </span>
              {running ? (
                // U2 — visible Stop affordance mirrors the Esc cancel.
                <button
                  type="button"
                  className="btn btn--ghost"
                  onClick={cancel}
                  style={composerRun}
                  aria-label="Stop query"
                  title="Stop query (Esc)"
                  data-testid="ask-stop"
                >
                  Stop
                </button>
              ) : null}
              <button
                type="submit"
                className="btn btn--accent"
                disabled={running || !draft.trim()}
                aria-busy={running}
                aria-label={
                  running
                    ? "Query running"
                    : !draft.trim()
                      ? "Type a query first to run"
                      : "Run query"
                }
                title={
                  running
                    ? "Query running…"
                    : !draft.trim()
                      ? "Type a query first to run"
                      : "Run query (⌘↵)"
                }
                style={composerRun}
              >
                {running ? "Running…" : "Run"}
              </button>
            </div>
          </form>
        </PaneBody>
          </div>
        </div>
        ) : view === "tools" ? (
          <ToolCatalog
            onUseInAsk={(code) => {
              setDraft(`What does ${code} show for `);
              setView("chat");
            }}
          />
        ) : view === "tasks" ? (
          <AskTasks sessionId={activeSessionId} />
        ) : view === "workflows" ? (
          <WorkflowsView onNotice={setNotice} />
        ) : view === "schedules" ? (
          <ScheduledQueriesPanel onNotice={setNotice} />
        ) : (
          <RunHistory
            onOpenSession={(id) => {
              setView("chat");
              void selectSession(id);
            }}
          />
        )}
        <PaneFooter>
          <span>turns · {thread.filter((t) => t.role === "user").length}</span>
          <span>
            elapsed · {lastResult ? formatMs(lastResult.elapsed_ms) : "—"}
          </span>
          <span>cost · {formatCurrency(costSpentUsd, { fractionDigits: 4 })}</span>
          {lastResult?.warnings?.length ? (
            <span>{lastResult.warnings.length} warn</span>
          ) : null}
        </PaneFooter>
      </Pane>
    </div>
  );
}

function EmptyAskState() {
  return (
    <div style={emptyShell}>
      <div className="ask-empty-eyebrow">Conversational query</div>
      <h2 className="ask-empty-h2">What can I help you with?</h2>
      <p className="ask-empty-body">
        Type a question or pick a suggestion. The query is planned, the relevant
        functions run, and the answer is compiled DETERMINISTICALLY from those
        outputs (not AI-written); a pane is then suggested for drilling deeper.
      </p>
    </div>
  );
}

function ThinkingBubble() {
  return (
    <div style={agentRow}>
      <div style={agentBubbleLoading}>
        <span style={dotPulse} />
        <span style={dotPulse} />
        <span style={dotPulse} />
        <span className="ask-thinking-meta">
          planning · searching · compiling
        </span>
      </div>
    </div>
  );
}

function ChatBubble({
  turn,
  expanded,
  onToggle,
  onOpen,
  onRegenerate,
  onCopy,
  onRemember,
  plan,
}: {
  turn: ChatTurn;
  expanded: boolean;
  onToggle: () => void;
  onOpen: (code: string, symbol?: string) => void;
  /** Present only on the latest answer when the pane is idle. */
  onRegenerate?: () => void;
  onCopy: () => void;
  onRemember?: () => void;
  plan: {
    steps: PlanStep[];
    runs: PlanRun[];
    running: boolean;
    onChange: (steps: PlanStep[]) => void;
    onRun: () => void;
  };
}) {
  if (turn.role === "user") {
    return (
      <div style={userRow}>
        <div style={userBubble}>{turn.query}</div>
      </div>
    );
  }
  if (turn.error) {
    return (
      <div style={agentRow}>
        {/* A3 — failures are announced. */}
        <div style={agentBubble} role="status" aria-live="polite">
          <Empty title="Ask failed" body={turn.error} icon="!" />
        </div>
      </div>
    );
  }
  const r = turn.result;
  if (!r) return null;
  // The badge describes the PLANNER only (plan_method). The answer text is always
  // compiled deterministically, so an LLM-written narrative must not read as "AI plan".
  const planMethod = r.plan_method ?? (r.was_llm_called ? "llm" : "deterministic");
  const llmPlanned = planMethod === "llm" && Boolean(r.model_used);
  // Audit A8 L: resolved once per turn — was recomputed per highlight and
  // three more times in the reasoning trace.
  const evidence = collectEvidence(r);
  // Activity rows: the streamed/stored trace when present, else the evidence refs.
  const activityCalls: AskTraceCall[] =
    turn.trace && turn.trace.length > 0
      ? turn.trace
      : evidence.map((e) => ({
          code: e.code ?? null,
          origin: e.branch,
          status: e.status,
          rows: typeof e.rows === "number" ? e.rows : null,
          elapsed_ms: typeof e.elapsed_ms === "number" ? e.elapsed_ms : null,
          sources: e.sources ?? [],
          data_mode: e.data_mode ?? null,
        }));
  return (
    <div style={agentRow}>
      {/* A3 — a blocking request resolves once, so a single polite
          announcement on arrival (no streaming spam). */}
      <div style={agentBubble} role="status" aria-live="polite">
        {/* Plan summary chip row */}
        <div style={planChipRow}>
          {/* F3 — honest per-turn plan-method badge. */}
          <span data-testid="ask-plan-method">
            <Pill
              tone={llmPlanned ? "accent" : "muted"}
              variant="soft"
              withDot={false}
            >
              {llmPlanned ? `Plan: AI (${r.model_used})` : "Plan: rule-based"}
            </Pill>
          </span>
          <Pill tone="accent" variant="soft" withDot={false}>
            intent · {r.plan.intent}
          </Pill>
          {r.plan.action ? (
            <Pill tone="muted" variant="soft" withDot={false}>
              action · {r.plan.action}
            </Pill>
          ) : null}
          {r.phases.map((p) => (
            <Pill key={p.name} tone="muted" variant="soft" withDot={false}>
              {p.name} · {formatMs(p.elapsed_ms)}
            </Pill>
          ))}
        </div>

        {/* Narrative */}
        <Markdown source={r.narrative} data-testid="ask-narrative" />
        <div style={answerActions}>
          <button
            type="button"
            style={answerActionButton}
            onClick={onCopy}
            aria-label="Copy answer as Markdown"
            title="Copy this answer with its function trace as Markdown"
          >
            Copy as Markdown
          </button>
          {onRemember ? (
            <button
              type="button"
              style={answerActionButton}
              onClick={onRemember}
              aria-label="Remember answer"
              title="Save this question and answer to agent memory (editable under Agents > Memory)"
            >
              Remember
            </button>
          ) : null}
          {onRegenerate ? (
            <button
              type="button"
              style={answerActionButton}
              onClick={onRegenerate}
              aria-label="Regenerate last answer"
              title="Regenerate last answer (Ctrl+R)"
            >
              Regenerate
            </button>
          ) : null}
        </div>

        {/* Highlights with ACTIONABLE citation chips (A4). Each [n] resolves
            to the matching evidence ref's function code (by index, then the
            first available) and opens that pane on click/Enter/Space. */}
        {r.highlights.length > 0 ? (
          <div style={highlightRow}>
            {r.highlights.map((h, i) => {
              const cite = evidence[i] ?? evidence[0];
              return (
                <HighlightWithCitation
                  key={`${h.label}-${i}`}
                  h={h}
                  index={i + 1}
                  code={cite?.code}
                  onOpen={onOpen}
                />
              );
            })}
          </div>
        ) : null}

        {/* Agent memory the model received for this answer (listed, never hidden). */}
        {r.injected_memory && r.injected_memory.length > 0 ? (
          <Card variant="elev-2" density="compact">
            <CardHeader trailing={`${r.injected_memory.length} entries`}>
              Memory used
            </CardHeader>
            <CardBody>
              <ul
                aria-label="Memory entries sent with this answer"
                className="u-text-11"
                style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 4 }}
              >
                {r.injected_memory.map((entry, index) => (
                  <li key={entry.id || `${index}`} className="u-flex u-items-center u-gap-8">
                    <Pill tone="muted" variant="ghost" withDot={false}>
                      {entry.type}
                    </Pill>
                    <span>{entry.text}</span>
                  </li>
                ))}
              </ul>
              <p className="u-text-mute u-text-11" style={{ margin: "6px 0 0" }}>
                Sent to the model as background context, not as evidence.
              </p>
            </CardBody>
          </Card>
        ) : null}
        {/* Reasoning trace expandable */}
        <button type="button" onClick={onToggle} style={traceToggle} aria-expanded={expanded}>
          <span className="u-text-accent">{expanded ? "▾" : "▸"}</span>
          <span>{expanded ? "Hide reasoning trace" : "Show reasoning trace"}</span>
        </button>

        {expanded ? (
          <div style={tracePanel}>
            {/* Plan detail */}
            <Card variant="elev-2" density="compact">
              <CardHeader>Plan</CardHeader>
              <CardBody>
                <dl style={dlGrid}>
                  <dt style={DT}>intent</dt>
                  <dd style={DD}>
                    <Pill tone="accent" variant="soft" withDot={false}>
                      {r.plan.intent}
                    </Pill>
                  </dd>
                  <dt style={DT}>action</dt>
                  <dd style={DD}>{r.plan.action}</dd>
                  <dt style={DT}>agents</dt>
                  <dd style={DD}>
                    {r.plan.agents.length === 0 ? "—" : r.plan.agents.join(" → ")}
                  </dd>
                  <dt style={DT}>rationale</dt>
                  <dd style={DD} className="u-text-secondary">{r.plan.rationale}</dd>
                </dl>
              </CardBody>
            </Card>

            {/* Branch fan-out */}
            {r.search.branches ? (
              <Card variant="elev-2" density="compact">
                <CardHeader trailing={`${Object.keys(r.search.branches).length} legs`}>
                  Briefing branches
                </CardHeader>
                <CardBody>
                  <FanoutBranches branches={r.search.branches} onOpen={onOpen} />
                </CardBody>
              </Card>
            ) : null}

            {/* Evidence */}
            {evidence.length > 0 ? (
              <Card variant="elev-2" density="compact">
                <CardHeader trailing={`${evidence.length} refs`}>Evidence</CardHeader>
                <CardBody>
                  <EvidenceTable evidence={evidence} onOpen={onOpen} />
                </CardBody>
              </Card>
            ) : null}
            {/* Tool activity: per-call code, params, status, rows, elapsed, source. */}
            <Card variant="elev-2" density="compact">
              <CardHeader trailing={`${activityCalls.length} calls`}>Activity</CardHeader>
              <CardBody>
                <ASKActivityTrace calls={activityCalls} />
              </CardBody>
            </Card>

            {/* Editable plan: edit, reorder, remove, then run the enabled steps. */}
            {plan.steps.length > 0 || plan.running || r.plan.rationale || r.usage !== undefined ? (
              <ASKPlanCard
                steps={plan.steps}
                rationale={r.plan.rationale}
                running={plan.running}
                onChange={plan.onChange}
                onRun={plan.onRun}
                runs={plan.runs}
                usage={r.usage ?? null}
              />
            ) : null}
          </div>
        ) : null}

        {/* Suggested view (always visible) */}
        <div style={vizRow}>
          <VizPanel result={r} onOpen={onOpen} />
        </div>
      </div>
    </div>
  );
}

function HighlightWithCitation({
  h,
  index,
  code,
  onOpen,
}: {
  h: AskHighlight;
  index: number;
  code?: string;
  onOpen?: (code: string, symbol?: string) => void;
}) {
  const tone =
    h.tone === "neutral"
      ? "muted"
      : (h.tone as "positive" | "negative" | "warn" | "muted");
  // A4 — when the citation resolves to a function code, the [n] chip is a
  // focusable button that opens that pane (keyboard via native <button>).
  const actionable = Boolean(code && onOpen);
  return (
    <span className="u-inline-flex u-items-center u-gap-4">
      <Pill tone={tone} variant="soft" withDot={false}>
        {h.label} · {h.value}
      </Pill>
      {actionable ? (
        <button
          type="button"
          style={citationButton}
          onClick={() => onOpen!(code!)}
          aria-label={`Source [${index}] — open ${code} pane`}
          title={`Source [${index}] · open ${code} pane`}
        >
          [{index}]
        </button>
      ) : (
        <span style={citationChip} title={`citation [${index}]`}>
          [{index}]
        </span>
      )}
    </span>
  );
}

function VizPanel({
  result,
  onOpen,
}: {
  result: AskResponse;
  onOpen: (code: string, symbol?: string) => void;
}) {
  const v = result.viz;
  if (v.kind === "none") {
    return (
      <span className="u-text-mute u-text-11">
        No visualization picked.
      </span>
    );
  }
  const hint = v.open_pane_hint;
  const panes = v.panes ?? (hint ? [hint] : []);
  return (
    <div className="u-flex u-gap-8 u-flex-wrap u-items-center">
      <Pill tone="muted" variant="soft" withDot={false}>
        viz · {v.kind}
      </Pill>
      {v.title ? (
        <Pill tone="muted" variant="soft" withDot={false}>
          {v.title}
        </Pill>
      ) : null}
      {v.rows_n != null ? (
        <Pill tone="muted" variant="soft" withDot={false}>
          {v.rows_n} rows
        </Pill>
      ) : null}
      <span className="u-flex-1" />
      {panes.map((p, i) => (
        <button
          key={`${p.code}-${p.symbol ?? "_"}-${i}`}
          type="button"
          className="btn btn--accent ask-open-btn"
          onClick={() => onOpen(p.code, p.symbol)}
        >
          Open {p.code}
          {p.symbol ? ` · ${p.symbol}` : ""}
        </button>
      ))}
    </div>
  );
}

function collectEvidence(result: AskResponse): AskEvidence[] {
  const direct = result.search.evidence ?? [];
  if (direct.length) return direct;
  const branches = result.search.branches ?? {};
  return Object.entries(branches).flatMap(([branch, value]) =>
    (value.evidence ?? []).map((item) => ({ branch, ...item })),
  );
}

function EvidenceTable({
  evidence,
  onOpen,
}: {
  evidence: AskEvidence[];
  onOpen?: (code: string, symbol?: string) => void;
}) {
  return (
    <div className="u-grid-gap-8">
      {evidence.map((item, index) => {
        const top = item.top?.filter(Boolean).slice(0, 4) ?? [];
        // A4 — each evidence ref opens its cited function/pane. The whole
        // [n]+code becomes a single focusable button when a code is present.
        const code = item.code && item.code !== "—" ? item.code : undefined;
        const actionable = Boolean(code && onOpen);
        return (
          <div
            key={`${item.branch ?? "root"}-${item.code ?? "?"}-${index}`}
            style={evidenceRow}
          >
            {actionable ? (
              <button
                type="button"
                style={citationButton}
                onClick={() => onOpen!(code!)}
                aria-label={`Source [${index + 1}] — open ${code} pane`}
                title={`Source [${index + 1}] · open ${code} pane`}
              >
                [{index + 1}]
              </button>
            ) : (
              <span style={citationChip} title={`reference [${index + 1}]`}>
                [{index + 1}]
              </span>
            )}
            <Pill tone="accent" variant="soft" withDot={false}>
              {item.branch ?? "root"}
            </Pill>
            {actionable ? (
              <button
                type="button"
                className="ask-evidence-code"
                style={evidenceCodeButton}
                onClick={() => onOpen!(code!)}
                aria-label={`Open ${code} pane`}
                title={`Open ${code} pane`}
              >
                {code}
              </button>
            ) : (
              <strong className="ask-evidence-code">{item.code ?? "—"}</strong>
            )}
            <span className="u-text-secondary u-text-10">
              {item.status ?? "ok"}
            </span>
            <span className="u-text-secondary u-text-10">
              {typeof item.rows === "number" ? `${item.rows} rows` : "— rows"}
            </span>
            <div className="ask-evidence-detail">
              <div className="ask-evidence-top" title={top.join(" · ")}>
                {top.length ? top.join(" · ") : item.reason ?? "No row evidence"}
              </div>
              <div className="ask-evidence-source">
                source · {(item.sources ?? []).join(" + ") || "—"} · elapsed ·{" "}
                {formatMs(item.elapsed_ms)}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

const DT: CSSProperties = {
  color: "var(--text-mute)",
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  letterSpacing: "0.06em",
  textTransform: "uppercase",
};
const DD: CSSProperties = {
  margin: 0,
  color: "var(--text-primary)",
  fontSize: "var(--font-size-sm)",
};

// ── Fan-out branch render (briefing intent) ──────────────────────────────

const BRANCH_PANE: Record<string, { code: string; label: string }> = {
  portfolio: { code: "PORT", label: "Portfolio" },
  scan: { code: "SCAN", label: "Scan" },
  news: { code: "TOP", label: "News" },
};

function FanoutBranches({
  branches,
  onOpen,
}: {
  branches: Record<string, AskFanoutBranch>;
  onOpen: (code: string, symbol?: string) => void;
}) {
  const order = ["portfolio", "scan", "news"].filter((k) => branches[k]);
  return (
    <div
      className="ask-fanout-grid"
      style={{ ["--u-cols" as string]: `${order.length || 1}` }}
    >
      {order.map((key) => {
        const branch = branches[key];
        const meta = BRANCH_PANE[key] ?? { code: "HOME", label: key };
        const summary = describeBranch(key, branch);
        return (
          <div key={key} style={branchCard}>
            <header style={branchHeader}>
              <strong style={branchTitle}>{meta.label}</strong>
              <Pill tone={summary.tone} variant="soft" withDot={false}>
                {summary.tag}
              </Pill>
            </header>
            <p style={branchLine}>{summary.line}</p>
            {summary.bullets ? (
              <ul style={branchBullets}>
                {summary.bullets.slice(0, 5).map((b, i) => (
                  <li key={i}>{b}</li>
                ))}
              </ul>
            ) : null}
            <div className="ask-branch-action">
              <button
                type="button"
                className="btn btn--accent ask-branch-btn"
                onClick={() => onOpen(meta.code)}
              >
                Open {meta.code}
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

interface BranchSummary {
  tag: string;
  tone: "neutral" | "positive" | "negative" | "warn" | "muted" | "accent";
  line: string;
  bullets?: string[];
}

function describeBranch(key: string, branch: AskFanoutBranch): BranchSummary {
  if (!branch || branch.kind === "error") {
    return {
      tag: "error",
      tone: "negative",
      line: (branch?.warnings ?? ["unknown error"]).slice(0, 1).join(" · "),
    };
  }
  const data = (branch.data ?? {}) as Record<string, unknown>;
  const inner =
    typeof data === "object" && data && "data" in data
      ? (data as { data?: unknown }).data
      : data;

  if (key === "portfolio") {
    const totals =
      inner && typeof inner === "object"
        ? ((inner as Record<string, unknown>).totals as
            | Record<string, unknown>
            | undefined)
        : undefined;
    const rawN = totals?.n_positions;
    const n = typeof rawN === "number" && Number.isFinite(rawN) ? rawN : null;
    const mv = totals?.market_value as number | undefined;
    return {
      tag: n === null ? "— pos" : `${n} pos`,
      tone: n !== null && n > 0 ? "neutral" : "muted",
      line: mv
        ? `Market value ≈ $${Math.round(mv).toLocaleString("en-US")}`
        : "No live market value (book may be empty).",
    };
  }
  if (key === "scan") {
    const rows =
      inner && typeof inner === "object"
        ? ((inner as Record<string, unknown>).rows as
            | Array<Record<string, unknown>>
            | undefined)
        : undefined;
    const n = rows?.length ?? 0;
    if (!n) {
      return { tag: "empty", tone: "muted", line: "Scanner produced no candidates." };
    }
    const long = rows!.filter((r) => r.direction === "LONG").length;
    const short = rows!.filter((r) => r.direction === "SHORT").length;
    const top = rows!.slice(0, 5).map((r) => {
      const sym = String(r.symbol ?? "?");
      const dir = String(r.direction ?? "?")[0] ?? "?";
      const conf = typeof r.confidence === "number" ? r.confidence.toFixed(0) : "—";
      return `${sym} (${dir} ${conf})`;
    });
    return {
      tag: `${long}L / ${short}S`,
      tone: long >= short ? "positive" : "negative",
      line: `${n} candidates surfaced.`,
      bullets: top,
    };
  }
  if (key === "news") {
    let count = 0;
    let titles: string[] = [];
    if (Array.isArray(inner)) {
      count = inner.length;
      titles = inner
        .slice(0, 5)
        .map((it) =>
          typeof it === "object" && it
            ? String((it as Record<string, unknown>).title ?? "")
            : "",
        )
        .filter(Boolean);
    } else if (inner && typeof inner === "object") {
      const items = (inner as Record<string, unknown>).items;
      if (Array.isArray(items)) {
        count = items.length;
        titles = items
          .slice(0, 5)
          .map((it) =>
            typeof it === "object" && it
              ? String((it as Record<string, unknown>).title ?? "")
              : "",
          )
          .filter(Boolean);
      }
    }
    return {
      tag: `${count} headlines`,
      tone: count ? "neutral" : "muted",
      line: count ? "Latest headlines via TOP." : "No headlines pulled.",
      bullets: titles,
    };
  }
  return { tag: branch.kind ?? "data", tone: "muted", line: "(opaque)" };
}

// ─── styles ────────────────────────────────────────────────────────────

const headerTrailing: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  flexWrap: "wrap",
};

const statusStrip: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 0,
  height: 22,
  padding: "0 8px",
  borderBottom: "1px solid var(--border-subtle)",
  background: "var(--surface-2)",
  fontFamily: "JetBrains Mono, monospace",
};

const threadColumn: CSSProperties = {
  flex: "1 1 auto",
  minHeight: 0,
  overflow: "auto",
  padding: "16px 14px",
  display: "flex",
  flexDirection: "column",
  gap: 12,
  background: "var(--bg)",
};

const emptyShell: CSSProperties = {
  margin: "auto",
  textAlign: "center",
  padding: 32,
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
};

const userRow: CSSProperties = {
  display: "flex",
  justifyContent: "flex-end",
};

const userBubble: CSSProperties = {
  maxWidth: "78%",
  padding: "10px 14px",
  background: "var(--accent-soft)",
  border: "1px solid color-mix(in srgb, var(--accent) 40%, transparent)",
  borderRadius: "var(--radius-lg)",
  borderTopRightRadius: 4,
  color: "var(--text-primary)",
  fontSize: "var(--font-size-md)",
  lineHeight: 1.5,
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
};

const agentRow: CSSProperties = {
  display: "flex",
  justifyContent: "flex-start",
};

const agentBubble: CSSProperties = {
  maxWidth: "92%",
  width: "92%",
  padding: "12px 14px",
  background: "var(--surface-2)",
  border: "1px solid var(--border-subtle)",
  borderLeft: "2px solid var(--accent)",
  borderRadius: "var(--radius-lg)",
  borderTopLeftRadius: 4,
  display: "grid",
  gap: 10,
};

const agentBubbleLoading: CSSProperties = {
  ...agentBubble,
  display: "inline-flex",
  width: "auto",
  alignItems: "center",
  padding: "10px 14px",
  gap: 5,
};

const dotPulse: CSSProperties = {
  width: 6,
  height: 6,
  borderRadius: "50%",
  background: "var(--accent)",
  animation: "showme-ask-pulse 1.2s infinite ease-in-out",
};

const planChipRow: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 6,
  alignItems: "center",
};


// Plain-text style for the answer while it is still streaming (the finished
// answer renders as Markdown).
const agentNarrative: CSSProperties = {
  margin: 0,
  fontSize: "var(--font-size-lg)",
  lineHeight: 1.55,
  color: "var(--text-primary)",
  whiteSpace: "pre-wrap",
  overflowWrap: "anywhere",
};

const highlightRow: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 6,
  alignItems: "center",
};

const traceToggle: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  gap: 6,
  width: "fit-content",
  padding: "4px 8px",
  background: "transparent",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-sm)",
  color: "var(--text-secondary)",
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  cursor: "pointer",
};

const tracePanel: CSSProperties = {
  display: "grid",
  gap: 8,
  padding: 8,
  background: "var(--surface-1)",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-sm)",
};

const dlGrid: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "84px 1fr",
  gap: "4px 10px",
  margin: 0,
};

const vizRow: CSSProperties = {
  paddingTop: 8,
  borderTop: "1px solid var(--border-subtle)",
};

const branchCard: CSSProperties = {
  background: "var(--surface-2)",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-md)",
  padding: 10,
  display: "flex",
  flexDirection: "column",
  gap: 6,
  minWidth: 0,
};

const branchHeader: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 6,
};

const branchTitle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-sm)",
  letterSpacing: "0.06em",
  textTransform: "uppercase",
  color: "var(--accent)",
};

const branchLine: CSSProperties = {
  margin: 0,
  fontSize: "var(--font-size-sm)",
  lineHeight: 1.45,
  color: "var(--text-secondary)",
};

const branchBullets: CSSProperties = {
  margin: 0,
  paddingLeft: 14,
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-secondary)",
  display: "flex",
  flexDirection: "column",
  gap: 2,
};

const evidenceRow: CSSProperties = {
  display: "grid",
  gridTemplateColumns: "auto 90px 60px 60px 50px",
  gap: 6,
  alignItems: "center",
  borderBottom: "1px solid var(--border-subtle)",
  paddingBottom: 6,
};

const citationChip: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  minWidth: 22,
  height: 16,
  padding: "0 4px",
  borderRadius: 4,
  background: "var(--accent-soft)",
  color: "var(--accent)",
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-xs)",
  fontWeight: 600,
  letterSpacing: "0.02em",
};

// A4 — actionable variant of the citation chip (clickable/focusable button).
const citationButton: CSSProperties = {
  ...citationChip,
  border: "1px solid color-mix(in srgb, var(--accent) 40%, transparent)",
  cursor: "pointer",
};

const evidenceCodeButton: CSSProperties = {
  background: "transparent",
  border: "none",
  padding: 0,
  cursor: "pointer",
  textAlign: "left",
  textDecoration: "underline",
  textUnderlineOffset: 2,
};

const disclosureRow: CSSProperties = {
  margin: 0,
  padding: "6px 14px",
  borderTop: "1px solid var(--border-subtle)",
  background: "var(--surface-1)",
  color: "var(--text-mute)",
  fontSize: "var(--font-size-2xs)",
  lineHeight: 1.45,
};

const historyStrip: CSSProperties = {
  display: "flex",
  alignItems: "center",
  flexWrap: "wrap",
  gap: 6,
  padding: "6px 14px",
  borderTop: "1px solid var(--border-subtle)",
  background: "var(--surface-1)",
};

const historyStripLabel: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  letterSpacing: "0.08em",
};

const historyChip: CSSProperties = {
  maxWidth: 220,
  height: 22,
  padding: "0 8px",
  borderRadius: 11,
  border: "1px solid var(--border-subtle)",
  background: "var(--surface-2)",
  color: "var(--text-secondary)",
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  cursor: "pointer",
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
};

const historyClear: CSSProperties = {
  height: 22,
  padding: "0 10px",
  borderRadius: 11,
  border: "1px solid var(--border-subtle)",
  background: "transparent",
  color: "var(--text-mute)",
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  cursor: "pointer",
};

const suggestionRow: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  gap: 6,
  padding: "8px 14px",
  borderTop: "1px solid var(--border-subtle)",
  background: "var(--surface-2)",
};

const suggestionChip: CSSProperties = {
  height: 24,
  padding: "0 10px",
  borderRadius: 12,
  border: "1px solid var(--border-subtle)",
  background: "var(--surface-1)",
  color: "var(--text-secondary)",
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  letterSpacing: "0.03em",
  cursor: "pointer",
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
  maxWidth: 220,
};

const composer: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 6,
  padding: "8px 14px 12px",
  borderTop: "1px solid var(--border-subtle)",
  background: "var(--surface-1)",
};

const composerInput: CSSProperties = {
  width: "100%",
  resize: "vertical",
  minHeight: 48,
  background: "var(--surface-2)",
  color: "var(--text-primary)",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-md)",
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-md)",
  padding: 10,
  outline: "none",
};

const composerActions: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
};

const composerRun: CSSProperties = {
  height: 28,
  padding: "0 16px",
  fontWeight: 600,
};

// Two-column body: saved-conversation sidebar beside the thread.
const viewTabsRow: CSSProperties = {
  padding: "4px 12px",
  display: "flex",
};

const bodyRow: CSSProperties = {
  display: "flex",
  flex: 1,
  minHeight: 0,
  minWidth: 0,
};

const mainColumn: CSSProperties = {
  display: "flex",
  flexDirection: "column",
  flex: 1,
  minWidth: 0,
  minHeight: 0,
};

const provisionalNote: CSSProperties = {
  display: "block",
  marginTop: 6,
  fontSize: 11,
};

const noticeRow: CSSProperties = {
  margin: "4px 0 0",
  fontSize: 12,
  color: "var(--text-mute)",
};

const modeGroup: CSSProperties = {
  display: "inline-flex",
  gap: 2,
  padding: 2,
  border: "1px solid var(--border-subtle)",
  borderRadius: 6,
};

function modeButton(active: boolean): CSSProperties {
  return {
    padding: "2px 10px",
    fontSize: 11,
    color: active ? "var(--text-primary)" : "var(--text-mute)",
    background: active ? "var(--surface-2)" : "transparent",
    border: "none",
    borderRadius: 4,
    cursor: "pointer",
  };
}

const answerActions: CSSProperties = {
  display: "flex",
  gap: 6,
  marginTop: 6,
};

const answerActionButton: CSSProperties = {
  padding: "2px 8px",
  fontSize: 11,
  color: "var(--text-mute)",
  background: "transparent",
  border: "1px solid var(--border-subtle)",
  borderRadius: 4,
  cursor: "pointer",
};
