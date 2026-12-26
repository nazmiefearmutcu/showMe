/**
 * TRAN — Earnings Transcript or Release.
 *
 * Renders the most recent earnings-call transcript harvested by the backend, or the
 * 8-K earnings press release when no transcript exists (labelled as a release)
 * (SEC 8-K exhibit flow): sections (Prepared Remarks / Q&A) of speaker+role
 * utterances, a persisted speaker filter built from the payload's distinct
 * speakers, and jump-to-section anchors. Data honesty: when the provider is
 * unavailable / not configured the pane says so explicitly — never fake text.
 */
import { foldSearchText } from "@/lib/search-fold";
import { useMemo, useState, type CSSProperties, type ReactNode } from "react";
import {
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Pill,
  Skeleton,
  StatusDivider,
  StatusSection,
} from "@/design-system";
import { usePersistentString } from "./function-control-state";
import { useFunction } from "@/lib/useFunction";
import { defaultSymbolForFunction } from "@/lib/symbols";
import { FunctionControlGroup, LoadStatePill, SegmentedControl } from "./function-controls";
import type { FunctionPaneProps } from "./registry-types";

interface TranUtterance {
  section?: string;
  speaker?: string;
  role?: string;
  utterance?: string;
  timestamp_seconds?: number | null;
  position?: number | null;
}

interface TranEvent {
  quarter?: string;
  form?: string;
  event_date?: string;
  filing_date?: string;
  source?: string;
  title?: string;
  source_url?: string;
}

interface TRANData {
  symbol?: string;
  status?: string;
  /**
   * "transcript", "filed_call_summary" (the company's own summary of its call) or
   * "earnings_press_release" (SEC 8-K EX-99.x, not a call).
   */
  document_type?: string;
  data_mode?: string;
  /** What to know about the document: filed summary, partial recording, older quarter. */
  notices?: string[];
  reason?: string;
  next_actions?: string[] | string;
  event?: TranEvent;
  utterances?: TranUtterance[];
}

const SECTION_LABELS: Record<string, string> = {
  prepared_remarks: "Prepared Remarks",
  qa: "Q&A",
  document: "Earnings Release",
};

const SPEAKER_KEY = "showme.tran.speaker";

function sectionLabel(section: string): string {
  return (
    SECTION_LABELS[section] ??
    section
      .split(/[_\s-]+/)
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" ")
  );
}

function sectionDomId(section: string): string {
  return `tran-section-${section.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`;
}

function formatTimestamp(seconds: number | null | undefined): string | null {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
    return null;
  }
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/**
 * Absolute-URL guard (MEET/BRIEF pattern): only `http(s)://` values become
 * links — a relative/opaque token must never turn into a broken or unsafe
 * `<a href>`. Returns null when no safe absolute URL exists.
 */
function safeHttpUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

/**
 * Client-side transcript search highlight: splits `text` on every
 * case-insensitive occurrence of `query` and wraps matches in <mark>. Returns
 * the original string untouched when the query is empty or has no match.
 */
function highlightMatches(text: string, query: string): ReactNode {
  if (!query) return text;
  // foldSearchText keeps the length, so the offsets below index the original text.
  const haystack = foldSearchText(text);
  const needle = foldSearchText(query);
  const nodes: ReactNode[] = [];
  let cursor = 0;
  let at = haystack.indexOf(needle, cursor);
  if (at === -1) return text;
  let key = 0;
  while (at !== -1) {
    if (at > cursor) nodes.push(text.slice(cursor, at));
    nodes.push(
      <mark key={key++} style={markStyle}>
        {text.slice(at, at + needle.length)}
      </mark>,
    );
    cursor = at + needle.length;
    at = haystack.indexOf(needle, cursor);
  }
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return nodes;
}

/**
 * Speaker persistence without the options list: distinct speakers only exist
 * after the payload arrives, so the stored raw string is read/written directly
 * (usePersistentOption validates against options at mount and would clobber
 * the stored choice before the payload loads).
 */
function usePersistedSpeaker(): readonly [string, (v: string) => void] {
  return usePersistentString(SPEAKER_KEY, "all");
}

interface TranSection {
  key: string;
  label: string;
  utterances: TranUtterance[];
}

function groupBySection(rows: TranUtterance[]): TranSection[] {
  const order: string[] = [];
  const buckets = new Map<string, TranUtterance[]>();
  for (const r of rows) {
    const key = (r.section ?? "").trim() || "other";
    if (!buckets.has(key)) {
      buckets.set(key, []);
      order.push(key);
    }
    buckets.get(key)?.push(r);
  }
  return order.map((key) => ({
    key,
    label: sectionLabel(key),
    utterances: buckets.get(key) ?? [],
  }));
}

export function TRANPane({ code, symbol }: FunctionPaneProps) {
  const [speaker, setSpeaker] = usePersistedSpeaker();
  // In-transcript search is a transient view (not persisted): it filters the
  // utterance ladder client-side, composed AFTER the speaker filter.
  const [search, setSearch] = useState("");
  const effectiveSymbol = symbol || defaultSymbolForFunction(code, ["EQUITY", "ETF"]);
  const { state, data, error, refetch } = useFunction<TRANData>({
    code,
    symbol: effectiveSymbol,
    params: {},
    enabled: !!effectiveSymbol,
  });

  const payload = data?.data;
  const utterances: TranUtterance[] = useMemo(
    () => (Array.isArray(payload?.utterances) ? payload.utterances : []),
    [payload],
  );
  const status = payload?.status ?? "—";

  const speakers = useMemo(() => {
    const set = new Set<string>();
    for (const r of utterances) {
      const name = (r.speaker ?? "").trim();
      if (name) set.add(name);
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [utterances]);

  const speakerOptions = useMemo(
    () => [{ value: "all", label: "All" }, ...speakers.map((s) => ({ value: s, label: s }))],
    [speakers],
  );

  const filtered = useMemo(
    () =>
      speaker === "all"
        ? utterances
        : utterances.filter((r) => (r.speaker ?? "").trim() === speaker),
    [utterances, speaker],
  );
  // Search composes with the speaker filter: it only ever narrows the
  // speaker-scoped rows (never re-introduces rows the speaker filter dropped).
  const searchQuery = search.trim();
  const visible = useMemo(() => {
    if (!searchQuery) return filtered;
    const needle = foldSearchText(searchQuery);
    return filtered.filter((r) => foldSearchText(r.utterance ?? "").includes(needle));
  }, [filtered, searchQuery]);
  const sections = useMemo(() => groupBySection(visible), [visible]);

  const quarter = payload?.event?.quarter ?? "";
  const eventDate = payload?.event?.event_date ?? "";
  const sourceUrl = safeHttpUrl(payload?.event?.source_url);
  const isOk = state === "ok" && status === "ok";
  const isDelayed = payload?.data_mode === "delayed_reference";
  const notices = Array.isArray(payload?.notices) ? payload.notices : [];
  // The SEC default path returns the 8-K earnings RELEASE, not a call transcript.
  const isRelease = payload?.document_type === "earnings_press_release";
  const isFiledSummary = payload?.document_type === "filed_call_summary";
  const docNoun = isRelease
    ? "Earnings Release"
    : isFiledSummary
      ? "Filed Call Summary"
      : "Earnings Call Transcript";
  // Lower-case noun for labels: a release or summary view must not say "transcript".
  const noun = isRelease ? "release" : isFiledSummary ? "summary" : "transcript";
  const totalUtterances = utterances.length;

  const jumpTo = (key: string) => {
    const el = document.getElementById(sectionDomId(key));
    el?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  };

  const body = !effectiveSymbol ? (
    <Empty title="Pick a symbol" body="TRAN needs an equity ticker." icon="⌖" />
  ) : state === "loading" || state === "idle" ? (
    <div className="u-grid-gap-8">
      <Skeleton height={28} />
      <Skeleton height={56} />
      <Skeleton height={72} />
      <Skeleton height={56} width="90%" />
    </div>
  ) : state === "error" ? (
    <Empty
      title="Function error"
      body={error?.message ?? "—"}
      icon="!"
      action={
        <button onClick={refetch} className="btn">
          Retry
        </button>
      }
    />
  ) : totalUtterances === 0 ? (
    <Empty
      title={
        status === "provider_unavailable"
          ? "Transcript provider unavailable"
          : status === "not_configured"
            ? "Transcript source not configured"
            : "No transcript returned"
      }
      body={
        payload?.reason ??
        `No ${isRelease ? "earnings release" : "earnings-call transcript"} was available for this symbol. Nothing is fabricated here — try another quarter.`
      }
      action={
        <button onClick={refetch} className="btn">
          Retry
        </button>
      }
    />
  ) : sections.length === 0 ? (
    searchQuery ? (
      <Empty
        title="No utterances match"
        body={`No utterances in ${
          speaker === "all" ? `this ${noun}` : `"${speaker}"'s remarks`
        } contain "${searchQuery}". The search never fabricates rows — clear it to see the full ladder.`}
        action={
          <button onClick={() => setSearch("")} className="btn">
            Clear search
          </button>
        }
      />
    ) : (
      <Empty
        title="No utterances for this speaker"
        body={`The ${noun} has ${totalUtterances} utterances, none from "${speaker}".`}
        action={
          <button onClick={() => setSpeaker("all")} className="btn">
            Show all speakers
          </button>
        }
      />
    )
  ) : (
    <div className="u-grid-gap-14">
      {notices.length > 0 ? (
        <div role="note" aria-label={`About this ${noun}`} className="u-text-warn">
          {notices.map((n) => (
            <div key={n}>{n}</div>
          ))}
        </div>
      ) : null}
      <div style={searchRowStyle}>
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={`Search ${noun}…`}
          aria-label={`Search ${noun}`}
          data-testid="tran-search-input"
          style={searchInputStyle}
        />
        {searchQuery ? (
          <>
            <span
              style={searchCountStyle}
              data-testid="tran-search-count"
              title={
                speaker === "all"
                  ? `Matches across all ${filtered.length} utterances`
                  : `Matches within ${speaker}'s ${filtered.length} utterances`
              }
            >
              {visible.length} of {filtered.length}
            </span>
            <button
              type="button"
              className="btn"
              onClick={() => setSearch("")}
              aria-label={`Clear ${noun} search`}
            >
              Clear
            </button>
          </>
        ) : null}
      </div>
      {sections.length > 1 ? (
        <nav style={jumpNavStyle} aria-label={`Jump to ${noun} section`}>
          <span style={jumpNavLabelStyle}>JUMP</span>
          {sections.map((s) => (
            <button
              key={s.key}
              type="button"
              className="btn"
              aria-label={`Jump to ${s.label}`}
              onClick={() => jumpTo(s.key)}
            >
              {s.label} · {s.utterances.length}
            </button>
          ))}
        </nav>
      ) : null}
      {sections.map((s) => (
        <section
          key={s.key}
          id={sectionDomId(s.key)}
          aria-label={`${noun.charAt(0).toUpperCase()}${noun.slice(1)} section: ${s.label}`}
          style={sectionStyle}
        >
          <h3 style={sectionHeadingStyle}>
            {s.label}
            <span style={sectionCountStyle}>{s.utterances.length} utt</span>
          </h3>
          {s.utterances.map((u, i) => {
            const ts = formatTimestamp(u.timestamp_seconds);
            return (
              <article
                key={u.position ?? i}
                className="tran-utterance"
                style={utteranceStyle}
              >
                <header style={utteranceHeadStyle}>
                  <span style={speakerStyle}>{(u.speaker ?? "").trim() || "Unknown"}</span>
                  {u.role ? <Pill tone="muted" variant="soft" withDot={false}>{u.role}</Pill> : null}
                  {ts ? <span style={tsStyle}>{ts}</span> : null}
                </header>
                <p style={utteranceTextStyle}>
                  {highlightMatches(u.utterance ?? "—", searchQuery)}
                </p>
              </article>
            );
          })}
        </section>
      ))}
    </div>
  );

  return (
    <div className="u-pane-host">
      <Pane>
        <PaneHeader
          code={code}
          title={`${docNoun} — ${effectiveSymbol || ""}`}
          subtitle={
            [
              effectiveSymbol || "—",
              quarter,
              eventDate,
              `${totalUtterances} utterances`,
            ]
              .filter(Boolean)
              .join(" · ")
          }
          trailing={
            <FunctionControlGroup>
              <Pill tone="muted" variant="soft" withDot={false}>
                {speakers.length} spk
              </Pill>
              <Pill tone={!isOk ? "warn" : isDelayed ? "muted" : "positive"} variant="soft">
                {!isOk ? status : isDelayed ? "delayed" : "live"}
              </Pill>
              {sourceUrl ? (
                <a
                  className="btn btn--ghost u-btn-mini"
                  href={sourceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-testid="tran-source-link"
                  aria-label="Open the source filing (new tab)"
                  title={sourceUrl}
                >
                  source ↗
                </a>
              ) : null}
              {speakers.length > 0 ? (
                <SegmentedControl
                  label="SPEAKER"
                  value={speakerOptions.some((o) => o.value === speaker) ? speaker : "all"}
                  options={speakerOptions}
                  onChange={setSpeaker}
                />
              ) : null}
              <LoadStatePill state={state} status={status} />

            </FunctionControlGroup>
          }
        />
        <PaneBody>{body}</PaneBody>
        <PaneFooter>
          <StatusSection
            label="source"
            value={payload?.event?.source || data?.sources?.join(", ") || "—"}
          />
          <StatusDivider />
          <StatusSection label="status" value={status} />
          <StatusDivider />
          <StatusSection label="utterances" value={filtered.length} />
          <StatusDivider />
          <StatusSection
            label="elapsed"
            value={`${data?.elapsed_ms?.toFixed(0) ?? "—"} ms`}
          />
          <StatusDivider />
          <StatusSection label="speaker" value={speaker === "all" ? "all" : speaker} tone="accent" />
        </PaneFooter>
      </Pane>
    </div>
  );
}

const markStyle: CSSProperties = {
  background: "var(--accent-soft)",
  color: "inherit",
  borderRadius: 2,
  padding: "0 1px",
};

const searchRowStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  flexWrap: "wrap",
};

const searchInputStyle: CSSProperties = {
  flex: "1 1 220px",
  minWidth: 160,
  maxWidth: 360,
  height: 26,
  padding: "0 8px",
  background: "var(--surface-2)",
  border: "1px solid var(--border-subtle)",
  borderRadius: "var(--radius-sm)",
  color: "var(--text-primary)",
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-sm)",
};

const searchCountStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-mute)",
  letterSpacing: "0.04em",
};

const jumpNavStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  flexWrap: "wrap",
};

const jumpNavLabelStyle: CSSProperties = {
  fontSize: "var(--font-size-2xs)",
  letterSpacing: 1,
  color: "var(--text-mute)",
};

const sectionStyle: CSSProperties = {
  display: "grid",
  gap: 10,
};

const sectionHeadingStyle: CSSProperties = {
  margin: 0,
  fontSize: "var(--font-size-md)",
  letterSpacing: 1.2,
  textTransform: "uppercase",
  color: "var(--accent, var(--text-primary))",
  display: "flex",
  alignItems: "baseline",
  gap: 8,
};

const sectionCountStyle: CSSProperties = {
  fontSize: "var(--font-size-2xs)",
  color: "var(--text-mute)",
  textTransform: "none",
  letterSpacing: 0.5,
};

const utteranceStyle: CSSProperties = {
  borderLeft: "2px solid var(--grid-color, var(--text-mute))",
  paddingLeft: 10,
  display: "grid",
  gap: 4,
};

const utteranceHeadStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 8,
  flexWrap: "wrap",
};

const speakerStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontWeight: 600,
  fontSize: "var(--font-size-md)",
  color: "var(--text-primary)",
};

const tsStyle: CSSProperties = {
  fontFamily: "JetBrains Mono, monospace",
  fontSize: "var(--font-size-sm)",
  color: "var(--text-mute)",
};

const utteranceTextStyle: CSSProperties = {
  margin: 0,
  whiteSpace: "pre-wrap",
  lineHeight: 1.5,
  color: "var(--text-primary)",
};
