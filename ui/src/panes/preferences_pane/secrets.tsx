import { useEffect, useState, type FormEvent } from "react";
import {
  Card,
  CardBody,
  CardHeader,
  Field,
  FieldRow,
  Pill,
} from "@/design-system";
import { toast } from "@/lib/toast";
import {
  deleteSecret,
  listSecrets,
  secretsBackend,
  setSecret,
  type KeychainEntry,
  type SecretsBackend,
} from "@/lib/secrets";
import { capabilities, type BiometricCapabilities } from "@/lib/biometric";
import "./llm-secrets.css";
import {
  deleteKey,
  fetchKeys,
  saveKey,
  testKey,
  type KeyStatus,
} from "@/lib/llm-config-api";

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function sourceLabel(row: KeyStatus): string {
  if (!row.configured) return "Not set";
  if (row.source === "environment") return "From environment";
  return "Saved in OS vault";
}

function sourceTone(row: KeyStatus): "positive" | "accent" | "muted" {
  if (!row.configured) return "muted";
  return row.source === "environment" ? "accent" : "positive";
}

/** One row per provider key: masked status, a write-only input, Save, Test and Remove. */
function ProviderKeyRow({ row, onChanged }: { row: KeyStatus; onChanged: (next: KeyStatus) => void }) {
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState<"save" | "test" | "delete" | null>(null);
  const [message, setMessage] = useState<{ tone: "ok" | "fail"; text: string } | null>(null);
  const vaultDown = row.vault_error !== null;
  const shadowed = row.source === "environment" && row.stored_in_vault;

  const onSave = async (event: FormEvent) => {
    event.preventDefault();
    if (!value.trim()) return;
    setBusy("save");
    setMessage(null);
    try {
      const next = await saveKey(row.id, value);
      setValue(""); // the typed key never stays in component state after saving
      onChanged(next);
      setMessage({ tone: "ok", text: "Saved to the OS vault. Press Test to verify it." });
    } catch (err) {
      setMessage({ tone: "fail", text: errorText(err) });
    } finally {
      setBusy(null);
    }
  };

  const onTest = async () => {
    setBusy("test");
    setMessage(null);
    try {
      const res = await testKey(row.id);
      if (res.status) onChanged(res.status);
      setMessage(
        res.ok
          ? { tone: "ok", text: `Verified · ${res.latency_ms} ms` }
          : {
              tone: "fail",
              text: `${res.message ?? res.error ?? "Test failed"}${res.latency_ms != null ? ` (${res.latency_ms} ms)` : ""}`,
            },
      );
    } catch (err) {
      setMessage({ tone: "fail", text: errorText(err) });
    } finally {
      setBusy(null);
    }
  };

  const onRemove = async () => {
    setBusy("delete");
    setMessage(null);
    try {
      const res = await deleteKey(row.id);
      onChanged(res.status);
      if (res.deleted) toast.warn("Key removed", row.label);
      setMessage({ tone: "ok", text: res.deleted ? "Removed from the OS vault." : "No vault entry to remove." });
    } catch (err) {
      setMessage({ tone: "fail", text: errorText(err) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="secrets-key-row" data-provider={row.id}>
      <div className="secrets-key-row__head">
        <span className="secrets-key-row__label">{row.label}</span>
        <code className="u-text-10 u-text-mute">{row.env}</code>
        <Pill tone={sourceTone(row)} withDot={false}>
          {sourceLabel(row)}
        </Pill>
        <span className="secrets-key-row__mask" style={{ fontVariantNumeric: "tabular-nums" }}>
          {row.masked ?? "—"}
        </span>
      </div>
      {row.note && <p className="u-text-11 u-text-mute">{row.note}</p>}
      {shadowed && (
        <p className="u-text-11 u-text-warn" role="status">
          The environment variable is active, so the saved vault key is not used until it is unset.
        </p>
      )}
      {vaultDown && (
        <p className="u-text-11 u-text-warn" role="alert">
          OS vault unavailable: {row.vault_error}
        </p>
      )}
      <form onSubmit={onSave} className="secrets-key-row__form" aria-label={`${row.label} key`}>
        <input
          type="password"
          className="ds-field__input"
          autoComplete="off"
          spellCheck={false}
          value={value}
          placeholder={row.configured ? "Replace key" : "Paste API key"}
          aria-label={`${row.label} API key`}
          onChange={(e) => setValue(e.target.value)}
          disabled={vaultDown || busy !== null}
        />
        <button
          type="submit"
          className="btn btn--accent u-btn-mini"
          disabled={!value.trim() || vaultDown || busy !== null}
        >
          {busy === "save" ? "Saving…" : "Save"}
        </button>
        {row.testable && (
          <button
            type="button"
            className="btn btn--ghost u-btn-mini"
            onClick={onTest}
            disabled={!row.configured || busy !== null}
          >
            {busy === "test" ? "Testing…" : "Test"}
          </button>
        )}
        {row.stored_in_vault && (
          <button
            type="button"
            className="btn btn--ghost u-btn-mini"
            onClick={onRemove}
            disabled={busy !== null}
            aria-label={`Remove ${row.label} key from the vault`}
          >
            {busy === "delete" ? "Removing…" : "Remove"}
          </button>
        )}
      </form>
      {message && (
        <div role={message.tone === "fail" ? "alert" : "status"} className={`secrets-key-row__msg secrets-key-row__msg--${message.tone}`}>
          {message.text}
        </div>
      )}
    </div>
  );
}

/** Per-provider key entry for LLM and data providers, stored in the OS vault. */
export function ProviderKeysSection() {
  const [rows, setRows] = useState<KeyStatus[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchKeys()
      .then((res) => {
        if (!cancelled) setRows(res.providers);
      })
      .catch((err) => {
        if (!cancelled) setError(errorText(err));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const onChanged = (next: KeyStatus) => {
    setRows((prev) => (prev ? prev.map((r) => (r.id === next.id ? next : r)) : prev));
  };

  const llmRows = rows?.filter((r) => r.kind === "llm") ?? [];
  const dataRows = rows?.filter((r) => r.kind === "data") ?? [];
  const configuredCount = rows?.filter((r) => r.configured).length ?? 0;

  return (
    <Card>
      <CardHeader
        trailing={
          rows ? (
            <Pill tone={configuredCount > 0 ? "positive" : "muted"} withDot={false}>
              {configuredCount} of {rows.length} set
            </Pill>
          ) : null
        }
      >
        API keys
      </CardHeader>
      <CardBody>
        <p className="secrets-note">
          Keys are stored in the OS credential vault (Windows Credential Manager, macOS Keychain or Secret Service).
          They never go to a file or to browser storage. The environment variable always takes precedence. Only the
          last four characters are shown.
        </p>
        {error && (
          <div role="alert" className="about-llm-error">
            Could not load API key status: {error}
          </div>
        )}
        {!rows && !error && <div role="status" className="u-text-11 u-text-mute">Loading key status…</div>}
        {llmRows.length > 0 && (
          <>
            <div className="about-llm-section-head">LLM providers</div>
            {llmRows.map((row) => (
              <ProviderKeyRow key={row.id} row={row} onChanged={onChanged} />
            ))}
          </>
        )}
        {dataRows.length > 0 && (
          <>
            <div className="about-llm-section-head u-mt-12">Data providers</div>
            {dataRows.map((row) => (
              <ProviderKeyRow key={row.id} row={row} onChanged={onChanged} />
            ))}
          </>
        )}
      </CardBody>
    </Card>
  );
}

/** Legacy free-form OS keychain entries (macOS app shell only). */
function KeychainEntriesSection() {
  const [entries, setEntries] = useState<KeychainEntry[]>([]);
  const [account, setAccount] = useState("");
  const [value, setValue] = useState("");
  const [caps, setCaps] = useState<BiometricCapabilities | null>(null);
  const [backend, setBackend] = useState<SecretsBackend>("browser");
  const writable = backend === "keychain";

  useEffect(() => {
    listSecrets().then(setEntries).catch(() => setEntries([]));
    capabilities().then(setCaps).catch(() => setCaps(null));
    secretsBackend().then(setBackend).catch(() => setBackend("unsupported"));
  }, []);

  const refresh = () => {
    listSecrets().then(setEntries).catch(() => setEntries([]));
  };

  const onSave = async () => {
    if (!account.trim() || !value) return;
    try {
      await setSecret(account.trim(), value);
      setValue("");
      setAccount("");
      refresh();
      toast.success("Secret stored", account.trim());
    } catch (err) {
      toast.error("Save failed", String(err));
    }
  };

  const onDelete = async (acct: string) => {
    try {
      const ok = await deleteSecret(acct);
      if (ok) {
        toast.warn("Secret removed", acct);
        refresh();
      }
    } catch (err) {
      toast.error("Delete failed", String(err));
    }
  };

  const backendNote = (() => {
    if (backend === "browser")
      return "Keychain is only available inside the native app. In browser preview this surface is read-only.";
    if (backend === "unsupported")
      return "The app shell exposes this list on macOS only. Provider keys above work on every platform.";
    return null;
  })();

  return (
    <Card>
      <CardHeader
        trailing={
          <span className="u-flex u-gap-6">
            <Pill
              tone={backend === "keychain" ? "positive" : backend === "browser" ? "muted" : "warn"}
              withDot={false}
            >
              {backend === "keychain" ? "Keychain" : backend === "browser" ? "Browser" : "Unsupported"}
            </Pill>
            {caps && (
              <Pill tone={caps.biometry_available ? "positive" : "muted"} withDot={false}>
                {caps.biometry_available
                  ? caps.biometry_kind === "face_id"
                    ? "Face ID"
                    : "Touch ID"
                  : "no biometry"}
              </Pill>
            )}
          </span>
        }
      >
        Other keychain entries
      </CardHeader>
      <CardBody>
        {backendNote && <p className="secrets-note">{backendNote}</p>}
        <FieldRow>
          <Field
            label="Account"
            value={account}
            onChange={(e) => setAccount(e.target.value)}
            placeholder="e.g. finnhub, openai"
          />
          <Field
            label="Secret"
            type="password"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder="paste API key"
            trailing={
              <button
                type="button"
                onClick={onSave}
                disabled={!writable || !account.trim() || !value}
                className="btn btn--accent u-btn-mini"
              >
                Save
              </button>
            }
          />
        </FieldRow>

        <div className="secrets-list">
          {entries.length === 0 && <span className="u-text-mute u-text-11">no stored secrets</span>}
          {entries.map((e) => (
            <div key={e.account} className="secrets-row">
              <span>{e.account}</span>
              <span className="u-text-mute u-text-10">{e.service.split(".").slice(-2).join(".")}</span>
              <button
                type="button"
                onClick={() => onDelete(e.account)}
                aria-label={`Delete ${e.account}`}
                className="btn btn--ghost secrets-del-btn"
              >
                ✕
              </button>
            </div>
          ))}
        </div>
      </CardBody>
    </Card>
  );
}

export function SecretsSection() {
  return (
    <>
      <ProviderKeysSection />
      <KeychainEntriesSection />
    </>
  );
}
