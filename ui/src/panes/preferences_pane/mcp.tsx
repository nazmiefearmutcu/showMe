/**
 * MCP servers: the preferences view of the external tool servers. It lists each
 * registered server with its live status, and lets the user choose whether a
 * server starts when showMe opens (auto-start). Adding, editing and removing
 * servers, and the tool matrix, stay in the MCP pane; this section links there.
 *
 * Data comes from the local MCP registry (the sidecar). Status re-reads on a
 * timer while this section is mounted, so no refresh control is needed. Secret
 * values are never shown here, only where they are stored.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Card, CardBody, CardHeader, Empty, Pill } from "@/design-system";
import { navigate } from "@/lib/router";
import { errorMessage, mcpApi, statusLabel, statusTone, type McpServer } from "@/lib/mcp";
import "./mcp.css";

const STATUS_POLL_MS = 5_000;

interface Notice {
  tone: "ok" | "fail";
  text: string;
}

function clock(now: Date): string {
  return now.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function McpSection() {
  const [servers, setServers] = useState<McpServer[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [checkedAt, setCheckedAt] = useState<Date | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  // Only the newest read may write state: an older poll that resolves after a
  // save's re-read must not put back the auto-start value the user just changed.
  const readSeq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++readSeq.current;
    try {
      const list = await mcpApi.listServers();
      if (mine !== readSeq.current) return;
      setServers(list.servers);
      setLoadError(null);
      setCheckedAt(new Date());
    } catch (err) {
      if (mine !== readSeq.current) return;
      setLoadError(
        `The sidecar did not answer, so MCP servers cannot be read (${errorMessage(err)}).`,
      );
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), STATUS_POLL_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  const setAutoStart = async (server: McpServer, next: boolean) => {
    setBusyId(server.id);
    setNotice(null);
    try {
      await mcpApi.updateServer(server.id, { auto_start: next });
      setNotice({
        tone: "ok",
        text: next
          ? `${server.name} will start when showMe opens.`
          : `${server.name} will not start automatically.`,
      });
      await load();
    } catch (err) {
      setNotice({ tone: "fail", text: `Could not save: ${errorMessage(err)}` });
    } finally {
      setBusyId(null);
    }
  };

  const pendingKeychain = (servers ?? []).filter(
    (s) => s.secret_storage === "file_pending_keychain",
  ).length;

  return (
    <Card>
      <CardHeader>MCP servers</CardHeader>
      <CardBody>
        <p className="mcp-prefs-note">
          External tool servers that showMe can call. Server secrets are kept in the OS
          keychain and are never shown here. Add, edit or remove servers in the MCP pane.
        </p>

        {loadError ? (
          <p role="alert" className="mcp-prefs-note" data-testid="mcp-prefs-error">
            {loadError}
          </p>
        ) : null}

        {servers !== null && servers.length === 0 && !loadError ? (
          <Empty
            title="No MCP servers yet"
            body="Connect a server from the catalog in the MCP pane. Nothing starts until you add one."
          />
        ) : null}

        {servers !== null && servers.length > 0 ? (
          <ul
            className="mcp-prefs-list"
            data-testid="mcp-prefs-list"
            aria-label="MCP servers"
          >
            {servers.map((server) => {
              const status = server.runtime.status;
              const checkboxId = `mcp-autostart-${server.id}`;
              return (
                <li
                  key={server.id}
                  className="mcp-prefs-row"
                  data-testid={`mcp-prefs-row-${server.id}`}
                >
                  <div>
                    <strong>{server.name}</strong>{" "}
                    <Pill tone="neutral" variant="soft" withDot={false}>
                      {server.transport === "stdio" ? "Local stdio" : "Remote HTTP"}
                    </Pill>{" "}
                    <Pill tone={statusTone(status)} variant="soft">
                      {statusLabel(status)}
                    </Pill>
                    {!server.enabled ? (
                      <Pill tone="neutral" variant="soft" withDot={false}>
                        Disabled
                      </Pill>
                    ) : null}
                    {server.runtime.last_error ? (
                      <p className="mcp-prefs-note">
                        Last error: {server.runtime.last_error}
                      </p>
                    ) : null}
                  </div>
                  <label htmlFor={checkboxId}>
                    <input
                      id={checkboxId}
                      type="checkbox"
                      checked={server.auto_start}
                      disabled={busyId === server.id}
                      onChange={(e) => void setAutoStart(server, e.currentTarget.checked)}
                    />{" "}
                    Start when showMe opens
                  </label>
                </li>
              );
            })}
          </ul>
        ) : null}

        {pendingKeychain > 0 ? (
          <p role="status" className="mcp-prefs-note" data-testid="mcp-prefs-keychain">
            {pendingKeychain === 1
              ? "One server still keeps its secrets in the registry file until the keychain accepts them."
              : `${pendingKeychain} servers still keep their secrets in the registry file until the keychain accepts them.`}{" "}
            Open the MCP pane and save the server again to move them.
          </p>
        ) : null}

        {notice ? (
          <p role="status" className="mcp-prefs-note" data-tone={notice.tone}>
            {notice.text}
          </p>
        ) : null}

        <p className="mcp-prefs-note" data-testid="mcp-prefs-source">
          Source: local MCP registry.{" "}
          {loadError
            ? checkedAt
              ? `The statuses above are from the last reading at ${clock(checkedAt)}.`
              : "No reading yet."
            : checkedAt
              ? `Checked ${clock(checkedAt)}.`
              : "Waiting for the first reading."}
        </p>

        <button type="button" onClick={() => navigate("#/fn/MCP")}>
          Open MCP servers
        </button>
      </CardBody>
    </Card>
  );
}
