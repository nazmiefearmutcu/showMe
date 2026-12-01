/**
 * Teams section of the Agent studio: a saved group of agents that runs either
 * in parallel (every member at once, results kept side by side) or under a
 * leader (the leader delegates and synthesises, when a model key is set).
 *
 * HONESTY: every member's trace is shown on its own. The run states whether a
 * model was called, names what was excluded (non-read-only functions), and
 * shows the as-of time. Without a model provider the leader mode says it ran
 * members in order and synthesised nothing.
 */
import { type CSSProperties, useCallback, useEffect, useState } from "react";
import { DataGrid, type DataGridColumn, Empty, Pill } from "@/design-system";
import {
  deleteStudioTeam,
  listStudioTeams,
  runStudioTeam,
  saveStudioTeam,
  type AgentTraceRow,
  type StudioAgent,
  type StudioTeam,
  type StudioTeamInput,
  type TeamMemberRun,
  type TeamMergedRow,
  type TeamLlmProfile,
  type TeamMode,
  type TeamModelStatus,
  type TeamRunResult,
} from "@/lib/agent-studio";

export const MAX_TEAM_MEMBERS = 8;

const PROFILE_LABELS: Record<TeamLlmProfile, string> = {
  fast: "Fast: the cheapest model the router has",
  deep: "Deep: the stronger model for the plan and synthesis (needs a key)",
};

const MODE_LABELS: Record<TeamMode, string> = {
  parallel: "Parallel: every member runs at once; results stay side by side",
  leader: "Leader: the leader delegates and synthesises (needs a model key)",
};

interface TeamForm {
  id: string | null;
  name: string;
  description: string;
  mode: TeamMode;
  llmProfile: TeamLlmProfile;
  members: string[];
  leaderId: string | null;
}

const EMPTY_TEAM_FORM: TeamForm = {
  id: null,
  name: "",
  description: "",
  mode: "parallel",
  llmProfile: "fast",
  members: [],
  leaderId: null,
};

const fieldStyle: CSSProperties = { display: "grid", gap: 4 };
const quietStyle: CSSProperties = { margin: 0 };

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Local, readable form of an ISO stamp; anything unparseable is shown as it is. */
function formatStamp(value: string): string {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? value : new Date(parsed).toLocaleString();
}

function formFromTeam(team: StudioTeam): TeamForm {
  return {
    id: team.id,
    name: team.name,
    description: team.description,
    mode: team.mode,
    llmProfile: team.llm_profile ?? "fast",
    members: [...team.members],
    leaderId: team.leader_id,
  };
}

const TRACE_COLUMNS: DataGridColumn<AgentTraceRow>[] = [
  {
    key: "code",
    header: "fn",
    width: "72px",
    render: (row) => <span className="u-mono">{row.code}</span>,
  },
  {
    key: "status",
    header: "status",
    width: "100px",
    render: (row) => (
      <Pill
        tone={
          row.status === "ok" ? "positive" : row.status === "skipped" ? "muted" : "negative"
        }
        variant="soft"
        withDot={false}
      >
        {row.status}
      </Pill>
    ),
  },
  { key: "data_mode", header: "data mode", width: "140px" },
  {
    key: "rows",
    header: "rows",
    width: "64px",
    numeric: true,
    render: (row) => (row.rows === null ? "—" : row.rows),
  },
  {
    key: "elapsed_ms",
    header: "ms",
    width: "72px",
    numeric: true,
    render: (row) => row.elapsed_ms.toFixed(0),
  },
  { key: "reason", header: "note" },
];

function memberLabel(member: TeamMemberRun): string {
  switch (member.status) {
    case "ok":
      return "ran";
    case "error":
      return "error";
    case "skipped":
      return "skipped";
    case "not_delegated":
      return "not delegated";
  }
}

function memberTone(member: TeamMemberRun): "positive" | "negative" | "muted" {
  if (member.status === "ok") return "positive";
  if (member.status === "error") return "negative";
  return "muted";
}

export function TeamsView({
  agents,
  onNotice,
}: {
  agents: StudioAgent[];
  onNotice: (text: string | null) => void;
}) {
  const [teams, setTeams] = useState<StudioTeam[]>([]);
  const [llm, setLlm] = useState<TeamModelStatus | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [form, setForm] = useState<TeamForm>(EMPTY_TEAM_FORM);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [query, setQuery] = useState("");
  const [symbol, setSymbol] = useState("");
  const [running, setRunning] = useState(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [result, setResult] = useState<TeamRunResult | null>(null);

  const refresh = useCallback(async () => {
    const env = await listStudioTeams();
    setTeams(env.teams);
    setLlm(env.llm);
  }, []);

  // Reloads when the agent list changes too: deleting an agent prunes teams on the server.
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        await refresh();
        if (alive) setLoadError(null);
      } catch (err) {
        if (alive) setLoadError(`Team store unavailable: ${errorText(err)}`);
      }
    })();
    return () => {
      alive = false;
    };
  }, [agents, refresh]);

  const agentName = (id: string): string => agents.find((a) => a.id === id)?.name ?? id;

  const selectTeam = (team: StudioTeam) => {
    setForm(formFromTeam(team));
    setError(null);
    setRunError(null);
    setResult(null);
  };

  const newTeam = () => {
    setForm(EMPTY_TEAM_FORM);
    setError(null);
    setRunError(null);
    setResult(null);
  };

  const toggleMember = (id: string, on: boolean) => {
    setForm((current) => {
      const members = on
        ? [...current.members, id]
        : current.members.filter((member) => member !== id);
      const leaderId = members.includes(current.leaderId ?? "")
        ? current.leaderId
        : (members[0] ?? null);
      return { ...current, members, leaderId };
    });
  };

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const input: StudioTeamInput = {
        name: form.name,
        description: form.description,
        mode: form.mode,
        llm_profile: form.llmProfile,
        members: form.members,
        leader_id: form.mode === "leader" ? form.leaderId : null,
      };
      const saved = await saveStudioTeam(input, form.id ?? undefined);
      setForm(formFromTeam(saved));
      onNotice(`Saved team "${saved.name}".`);
      await refresh();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!form.id) return;
    try {
      await deleteStudioTeam(form.id);
      onNotice(`Deleted team "${form.name}".`);
      setForm(EMPTY_TEAM_FORM);
      setResult(null);
      await refresh();
    } catch (err) {
      setError(errorText(err));
    }
  };

  const run = async () => {
    if (!form.id) return;
    setRunning(true);
    setRunError(null);
    try {
      setResult(
        await runStudioTeam(form.id, { query, symbol: symbol.trim() || undefined }),
      );
    } catch (err) {
      setRunError(errorText(err));
    } finally {
      setRunning(false);
    }
  };

  if (agents.length === 0) {
    return (
      <Empty
        title="No agents to team up yet"
        body="Create at least one agent in the Agents section, then group agents into a team here."
      />
    );
  }

  return (
    <div
      style={{ display: "grid", gridTemplateColumns: "minmax(180px, 240px) 1fr", gap: 12 }}
    >
      <aside
        aria-label="Saved teams"
        style={{ display: "flex", flexDirection: "column", gap: 8 }}
      >
        <div className="u-flex u-gap-6" style={{ flexWrap: "wrap" }}>
          <button type="button" className="btn u-btn-26" onClick={newTeam}>
            New team
          </button>
        </div>
        {loadError && (
          <div role="status" className="u-text-negative u-text-11">
            {loadError}
          </div>
        )}
        {teams.length === 0 ? (
          <Empty
            title="No teams yet"
            body="Pick members and a mode, then save the team to run it."
          />
        ) : (
          <ul
            style={{
              listStyle: "none",
              padding: 0,
              margin: 0,
              display: "flex",
              flexDirection: "column",
              gap: 4,
            }}
          >
            {teams.map((team) => (
              <li key={team.id}>
                <button
                  type="button"
                  className="btn u-btn-26"
                  aria-pressed={form.id === team.id}
                  onClick={() => selectTeam(team)}
                  style={{ width: "100%", justifyContent: "flex-start" }}
                >
                  {team.name}
                  <span className="u-text-mute u-text-11">
                    {" "}
                    · {team.mode} · {team.members.length}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </aside>

      <div style={{ display: "flex", flexDirection: "column", gap: 12, minWidth: 0 }}>
        {llm && !llm.available && (
          <p role="note" className="u-text-mute u-text-11" style={quietStyle}>
            No model provider is configured{llm.reason ? ` (${llm.reason})` : ""}. Parallel
            teams run without a model. Leader mode runs members in order and does not
            delegate or synthesise until an Anthropic or OpenAI key is saved.
          </p>
        )}

        <form
          aria-label="Team definition"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
          style={{ display: "grid", gap: 8 }}
        >
          <label style={fieldStyle}>
            <span>Team name</span>
            <input
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              maxLength={80}
              required
            />
          </label>
          <label style={fieldStyle}>
            <span>Mode</span>
            <select
              value={form.mode}
              onChange={(e) => {
                const mode = e.target.value as TeamMode;
                setForm({
                  ...form,
                  mode,
                  leaderId:
                    mode === "leader" ? (form.leaderId ?? form.members[0] ?? null) : null,
                });
              }}
            >
              {(Object.keys(MODE_LABELS) as TeamMode[]).map((mode) => (
                <option key={mode} value={mode}>
                  {MODE_LABELS[mode]}
                </option>
              ))}
            </select>
          </label>
          {form.mode === "leader" && (
            <label style={fieldStyle}>
              <span>Model profile</span>
              <select
                aria-label="Model profile"
                value={form.llmProfile}
                onChange={(e) => setForm({ ...form, llmProfile: e.target.value as TeamLlmProfile })}
              >
                {(Object.keys(PROFILE_LABELS) as TeamLlmProfile[]).map((profile) => (
                  <option key={profile} value={profile}>
                    {PROFILE_LABELS[profile]}
                  </option>
                ))}
              </select>
            </label>
          )}
          {form.mode === "leader" && (
            <label style={fieldStyle}>
              <span>Leader</span>
              <select
                value={form.leaderId ?? ""}
                disabled={form.members.length === 0}
                onChange={(e) => setForm({ ...form, leaderId: e.target.value || null })}
              >
                {form.members.map((id) => (
                  <option key={id} value={id}>
                    {agentName(id)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <fieldset
            style={{
              display: "grid",
              gap: 4,
              border: "1px solid var(--border-subtle)",
              borderRadius: 4,
              padding: 8,
            }}
          >
            <legend className="u-text-11">
              Members ({form.members.length}/{MAX_TEAM_MEMBERS})
            </legend>
            {agents.map((agent) => {
              const checked = form.members.includes(agent.id);
              const full = !checked && form.members.length >= MAX_TEAM_MEMBERS;
              return (
                <label key={agent.id} className="u-flex u-items-center u-gap-6">
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={full}
                    onChange={(e) => toggleMember(agent.id, e.target.checked)}
                  />
                  <span>{agent.name}</span>
                  <span className="u-text-mute u-text-11">
                    {agent.functions.length} functions
                  </span>
                </label>
              );
            })}
          </fieldset>
          <div className="u-flex u-gap-6" style={{ flexWrap: "wrap" }}>
            <button type="submit" className="btn u-btn-26" disabled={saving}>
              {saving ? "Saving..." : form.id ? "Save team" : "Create team"}
            </button>
            {form.id && (
              <button type="button" className="btn u-btn-26" onClick={() => void remove()}>
                Delete team
              </button>
            )}
          </div>
          {error && (
            <div role="status" className="u-text-negative u-text-11">
              {error}
            </div>
          )}
        </form>

        {form.id ? (
          <section aria-label="Run team" style={{ display: "grid", gap: 8 }}>
            <div
              className="u-flex u-gap-6"
              style={{ flexWrap: "wrap", alignItems: "flex-end" }}
            >
              <label style={{ ...fieldStyle, flex: "1 1 220px" }}>
                <span>Query</span>
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  maxLength={500}
                />
              </label>
              <label style={{ ...fieldStyle, width: 120 }}>
                <span>Symbol</span>
                <input
                  value={symbol}
                  onChange={(e) => setSymbol(e.target.value)}
                  maxLength={24}
                />
              </label>
              <button
                type="button"
                className="btn u-btn-26"
                disabled={running}
                onClick={() => void run()}
              >
                {running ? "Running..." : "Run team"}
              </button>
            </div>
            {runError && (
              <div role="status" className="u-text-negative u-text-11">
                {runError}
              </div>
            )}
            {result && <TeamRunView result={result} />}
          </section>
        ) : (
          <p className="u-text-mute u-text-11" style={quietStyle}>
            Save the team to run it.
          </p>
        )}
      </div>
    </div>
  );
}

const MERGED_COLUMNS: DataGridColumn<TeamMergedRow>[] = [
  { key: "agent_name", header: "member", render: (row) => row.agent_name ?? "unknown" },
  {
    key: "code",
    header: "fn",
    width: "72px",
    render: (row) => <span className="u-mono">{row.code}</span>,
  },
  {
    key: "status",
    header: "status",
    width: "100px",
    render: (row) => (
      <Pill
        tone={row.status === "ok" ? "positive" : row.status === "skipped" ? "muted" : "negative"}
        variant="soft"
        withDot={false}
      >
        {row.status}
      </Pill>
    ),
  },
  {
    key: "rows",
    header: "rows",
    align: "right",
    width: "72px",
    render: (row) => <span style={{ fontVariantNumeric: "tabular-nums" }}>{row.rows ?? "n/a"}</span>,
  },
  { key: "data_mode", header: "data", render: (row) => row.data_mode ?? "n/a" },
];

function TeamRunView({ result }: { result: TeamRunResult }) {
  return (
    <div data-testid="team-run-result" style={{ display: "grid", gap: 8 }}>
      <div className="u-text-mute u-text-11">
        {result.mode === "leader" ? "Leader run" : "Parallel run"} · as of{" "}
        {formatStamp(result.completed_at)} · {result.elapsed_ms.toFixed(0)} ms ·{" "}
        {result.answered} answered · {result.failed} did not
      </div>
      <div className="u-text-mute u-text-11" role="status">
        {result.llm.called
          ? `Model: ${result.llm.model ?? "unknown"} · cost $${result.llm.cost_usd.toFixed(4)}`
          : "No language model was called."}
        {result.llm.error ? ` Model error: ${result.llm.error}.` : ""}
      </div>
      {result.delegation && (
        <div className="u-text-mute u-text-11">
          Delegation:{" "}
          {result.delegation.source === "model"
            ? "planned by the leader model"
            : `fallback, every member ran (${result.delegation.reason ?? "no plan"})`}
        </div>
      )}
      <p style={{ ...quietStyle, whiteSpace: "pre-wrap" }}>{result.narrative}</p>
      {result.mode === "parallel" && result.merged && (
        <DataGrid
          rows={result.merged}
          columns={MERGED_COLUMNS}
          rowKey={(row) => `${row.agent_id ?? row.agent_name}:${row.code}`}
          density="compact"
          empty="no member ran a function"
          ariaLabel="Merged parallel result"
        />
      )}
      {result.members.map((member) => (
        <MemberBlock key={member.agent_id} member={member} />
      ))}
    </div>
  );
}

function MemberBlock({ member }: { member: TeamMemberRun }) {
  return (
    <section aria-label={`Member ${member.agent_name}`} style={{ display: "grid", gap: 6 }}>
      <div className="u-flex u-items-center u-gap-6" style={{ flexWrap: "wrap" }}>
        <strong>{member.agent_name}</strong>
        <Pill tone={memberTone(member)} variant="soft" withDot={false}>
          {memberLabel(member)}
        </Pill>
        {member.answered !== undefined && (
          <span className="u-text-mute u-text-11">
            {member.answered} answered · {member.failed ?? 0} did not
          </span>
        )}
      </div>
      {member.assignment && (
        <p className="u-text-mute u-text-11" style={quietStyle}>
          Assignment: {member.assignment}
        </p>
      )}
      {member.excluded_functions.length > 0 && (
        <p className="u-text-mute u-text-11" style={quietStyle}>
          Not run (not read-only): {member.excluded_functions.join(", ")}
        </p>
      )}
      {member.run === null && member.reason && (
        <p className="u-text-mute u-text-11" style={quietStyle}>
          {member.reason}
        </p>
      )}
      {member.run && (
        <DataGrid
          rows={member.run.trace}
          columns={TRACE_COLUMNS}
          rowKey={(row) => row.code}
          density="compact"
          empty="this member has no allowed functions"
          ariaLabel={`${member.agent_name} function trace`}
        />
      )}
    </section>
  );
}
