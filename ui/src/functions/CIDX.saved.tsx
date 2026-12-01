/**
 * Saved custom indexes for the CIDX pane.
 *
 * Save the current form under a name, reload any saved index back into the
 * form, and track each one's value against its benchmark. Each row is
 * recomputed by CIDX from yfinance closes; a failed row says why instead of
 * showing a number. While this tab is open the rows refresh every five minutes.
 */
import { useCallback, useEffect, useState } from "react";
import { DataGrid, type DataGridColumn } from "@/design-system";
import { confirmAction } from "@/lib/confirm";
import { runFunction } from "@/lib/functions";
import { formatMissing, formatNumberFixed, formatPercent } from "@/lib/format";
import {
  deleteSavedIndex,
  formForSaved,
  latestAsOf,
  listSavedIndexes,
  paramsForSaved,
  pendingTracking,
  saveIndex,
  trackingFromReport,
  type CidxFormState,
  type SavedIndex,
  type TrackingRow,
} from "./CIDX.saved-model";
import { CIDX_METHOD_LABELS, CIDX_REBALANCE_LABELS, type CidxReport } from "./CIDX-model";

/** Re-track the saved indexes this often while the tab is open. */
export const SAVED_TRACK_INTERVAL_MS = 5 * 60 * 1000;
const MAX_TRACKED = 20;
const PCT = { fromFraction: true, digits: 2 } as const;
const PCT_SIGNED = { fromFraction: true, signed: true, digits: 2 } as const;

export interface SavedIndexPanelProps {
  form: CidxFormState;
  onLoad: (form: CidxFormState) => void;
}

function pct(v: number | null, signed = false): string {
  return v === null ? formatMissing : formatPercent(v, signed ? PCT_SIGNED : PCT);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : "The request failed.";
}

interface SavedRow {
  def: SavedIndex;
  track: TrackingRow;
}

export function SavedIndexPanel({ form, onLoad }: SavedIndexPanelProps) {
  const [saved, setSaved] = useState<SavedIndex[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tracking, setTracking] = useState<Record<string, TrackingRow>>({});
  const [name, setName] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);

  const reload = useCallback(async () => {
    try {
      setSaved(await listSavedIndexes());
      setLoadError(null);
    } catch (err) {
      setLoadError(errorText(err));
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  // Track every saved index against its benchmark. Runs on load, after a change to
  // the list, and on the five-minute timer while this panel is mounted.
  useEffect(() => {
    if (!saved) return undefined;
    let cancelled = false;
    const targets = saved.slice(0, MAX_TRACKED);
    setTracking((prev) => {
      const next: Record<string, TrackingRow> = {};
      for (const def of targets) next[def.id] = prev[def.id] ?? pendingTracking();
      return next;
    });
    void (async () => {
      const settled = await Promise.allSettled(
        targets.map((def) =>
          runFunction<CidxReport>("CIDX", { params: paramsForSaved(def) }),
        ),
      );
      if (cancelled) return;
      const next: Record<string, TrackingRow> = {};
      settled.forEach((res, i) => {
        const def = targets[i];
        if (!def) return;
        if (res.status === "fulfilled") {
          next[def.id] = trackingFromReport(res.value.data as CidxReport | undefined);
        } else {
          next[def.id] = trackingFromReport(undefined, errorText(res.reason));
        }
      });
      setTracking(next);
    })();
    return () => {
      cancelled = true;
    };
  }, [saved, tick]);

  useEffect(() => {
    const id = window.setInterval(() => setTick((t) => t + 1), SAVED_TRACK_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, []);

  const save = async () => {
    const trimmed = name.trim();
    if (!trimmed) {
      setMessage("Enter a name for this index.");
      return;
    }
    const existed = saved?.some((d) => d.name === trimmed) ?? false;
    setBusy(true);
    try {
      const def = await saveIndex(trimmed, form);
      setMessage(`${existed ? "Updated" : "Saved"} ${def.name}.`);
      setName("");
      await reload();
    } catch (err) {
      setMessage(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (def: SavedIndex) => {
    const ok = await confirmAction({
      title: `Delete ${def.name}?`,
      body: "The saved recipe is removed from this machine. Market data is not affected.",
      primary: "Delete index",
      destructive: true,
    });
    if (!ok) return;
    setBusy(true);
    try {
      await deleteSavedIndex(def.id);
      setMessage(`Deleted ${def.name}.`);
      await reload();
    } catch (err) {
      setMessage(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  // Only the first MAX_TRACKED definitions are re-computed; the rest say so instead of waiting forever.
  const rows: SavedRow[] = (saved ?? []).map((def, i) => ({
    def,
    track:
      i >= MAX_TRACKED
        ? trackingFromReport(
            undefined,
            `Not tracked: only the first ${MAX_TRACKED} saved indexes are recomputed. Delete one to track this.`,
          )
        : (tracking[def.id] ?? pendingTracking()),
  }));
  const asOf = latestAsOf(rows.map((r) => r.track));

  const columns: DataGridColumn<SavedRow>[] = [
    { key: "name", header: "Index", render: (r) => r.def.name },
    {
      key: "method",
      header: "Method",
      render: (r) =>
        `${CIDX_METHOD_LABELS[r.def.method]} · ${CIDX_REBALANCE_LABELS[r.def.rebalance]}`,
    },
    {
      key: "names",
      header: "Symbols",
      align: "right",
      numeric: true,
      render: (r) => String(r.def.symbols.length),
    },
    {
      key: "level",
      header: "Level (base 100)",
      align: "right",
      numeric: true,
      render: (r) =>
        r.track.lastLevel === null
          ? formatMissing
          : formatNumberFixed(r.track.lastLevel, 1),
    },
    {
      key: "index_return",
      header: "Index return",
      align: "right",
      numeric: true,
      render: (r) => pct(r.track.indexReturn, true),
    },
    {
      key: "benchmark",
      header: "Benchmark",
      align: "right",
      numeric: true,
      render: (r) => `${r.def.benchmark} ${pct(r.track.benchmarkReturn, true)}`,
    },
    {
      key: "excess",
      header: "vs benchmark",
      align: "right",
      numeric: true,
      render: (r) => pct(r.track.excessReturn, true),
    },
    {
      key: "status",
      header: "Status",
      sortable: false,
      render: (r) => {
        if (r.track.status === "ok")
          return r.track.asOf ? `As of ${r.track.asOf}` : "Tracked";
        if (r.track.status === "pending") return "Calculating…";
        return r.track.reason ?? "Unavailable";
      },
    },
    {
      key: "actions",
      header: "",
      sortable: false,
      align: "right",
      render: (r) => (
        <span style={{ display: "inline-flex", gap: 6 }}>
          <button
            type="button"
            onClick={() => onLoad(formForSaved(r.def))}
            aria-label={`Load ${r.def.name}`}
            style={{ fontSize: 12 }}
          >
            Load
          </button>
          <button
            type="button"
            onClick={() => void remove(r.def)}
            aria-label={`Delete ${r.def.name}`}
            disabled={busy}
            style={{ fontSize: 12 }}
          >
            Delete
          </button>
        </span>
      ),
    },
  ];

  return (
    <div className="u-grid-gap-8" style={{ display: "grid", gap: 10 }}>
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 8,
          alignItems: "end",
          fontSize: 12,
        }}
      >
        <label style={{ display: "grid", gap: 4 }}>
          <span>Save the current form as</span>
          <input
            aria-label="Saved index name"
            type="text"
            maxLength={64}
            value={name}
            placeholder="Quality tilt"
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void save();
            }}
          />
        </label>
        <button type="button" onClick={() => void save()} disabled={busy}>
          Save index
        </button>
        {message ? (
          <span role="status" style={{ color: "var(--text-mute)" }}>
            {message}
          </span>
        ) : null}
        {loadError ? (
          <span role="alert" style={{ color: "var(--negative)" }}>
            Saved indexes unavailable: {loadError}
          </span>
        ) : null}
      </div>
      <DataGrid
        ariaLabel="Saved custom indexes"
        columns={columns}
        rows={rows}
        rowKey={(r) => r.def.id}
        empty={
          saved === null
            ? "Loading saved indexes…"
            : "No saved indexes yet. Save the current form to track it here."
        }
      />
      <span style={{ fontSize: 12, color: "var(--text-mute)" }}>
        Tracked by recomputing CIDX from yfinance daily closes, every five minutes while
        open
        {asOf ? ` · latest close ${asOf}` : ""}. Price returns only; a row that cannot be
        computed shows why.
      </span>
    </div>
  );
}

export default SavedIndexPanel;
