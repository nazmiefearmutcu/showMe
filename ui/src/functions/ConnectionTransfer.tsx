/**
 * Export / import bar for the CONN pane. Export writes connection metadata
 * with secrets redacted by construction. Import reads a file and previews
 * the connections it holds; keys are entered per connection afterwards, so
 * nothing is saved from the file itself.
 */
import { useRef, useState } from "react";
import type { CredentialRecord } from "@/lib/exchange-store";
import {
  buildConnectionFile,
  connectionFileName,
  downloadConnectionFile,
  parseConnectionFile,
  type ConnectionImportResult,
} from "@/lib/connection-transfer";

interface ConnectionTransferProps {
  credentials: readonly CredentialRecord[];
  /** Open the exchange of an imported connection so its keys can be entered. */
  onPickExchange: (exchangeId: string) => void;
}

export function ConnectionTransfer({
  credentials,
  onPickExchange,
}: ConnectionTransferProps) {
  const [preview, setPreview] = useState<ConnectionImportResult | null>(null);
  const [exportNote, setExportNote] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement | null>(null);

  const exportNow = () => {
    const now = new Date();
    const ok = downloadConnectionFile(
      connectionFileName(now),
      JSON.stringify(buildConnectionFile(credentials, now), null, 2),
    );
    setExportNote(
      ok
        ? `Exported ${credentials.length} connection${credentials.length === 1 ? "" : "s"}. Secrets are not included.`
        : "This host cannot save files, so the export was not written.",
    );
  };

  const onFile = async (file: File | undefined) => {
    if (!file) return;
    let text = "";
    try {
      text = await file.text();
    } catch {
      setPreview({
        ok: false,
        connections: [],
        rejected: [],
        error: "The file could not be read.",
      });
      return;
    }
    setPreview(parseConnectionFile(text));
  };

  return (
    <div
      data-testid="conn-transfer"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 6,
        fontSize: "var(--font-size-sm)",
      }}
    >
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
        <button type="button" onClick={exportNow}>
          Export to file
        </button>
        <button type="button" onClick={() => fileInput.current?.click()}>
          Import from file…
        </button>
        <input
          ref={fileInput}
          type="file"
          accept="application/json,.json"
          aria-label="Import connections file"
          hidden
          onChange={(e) => {
            void onFile(e.target.files?.[0]);
            e.target.value = "";
          }}
        />
      </div>
      {exportNote && (
        <div role="status" className="u-text-mute">
          {exportNote}
        </div>
      )}
      {preview && (
        <div
          data-testid="conn-import-preview"
          style={{ display: "flex", flexDirection: "column", gap: 4 }}
        >
          {preview.error ? (
            <div role="alert" style={{ color: "var(--negative)" }}>
              {preview.error}
            </div>
          ) : (
            <>
              <div>
                {preview.connections.length} connection
                {preview.connections.length === 1 ? "" : "s"} ready to set up. Keys are
                entered per connection and are never read from the file.
              </div>
              {preview.connections.map((c, i) => (
                <button
                  key={`${c.exchange_id}-${i}`}
                  type="button"
                  onClick={() => onPickExchange(c.exchange_id)}
                  style={{ textAlign: "left" }}
                >
                  {c.account_label} · {c.exchange_id} · {c.permissions.join(", ")}
                </button>
              ))}
              {preview.rejected.map((r) => (
                <div key={r.position} className="u-text-mute">
                  Entry {r.position} skipped: {r.reason}
                </div>
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}
