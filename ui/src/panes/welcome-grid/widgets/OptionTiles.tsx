/**
 * Options tiles on the OMON payload: a snapshot (put/call ratio, max pain,
 * ATM IV) and the open-interest profile with the max-pain marker. Both read
 * the same underlier, chosen once per viewer and shared by the two tiles.
 */
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Empty } from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { OiProfileChart, fmtStrike } from "@/functions/OMON-charts";
import type { ChainRow } from "@/functions/OMON-math";
import { useHomeRefreshEpoch } from "../home-refresh";
import { StatCell, TileFooter } from "./TileParts";
import { useSymbolList } from "./widget-storage";
import {
  distanceFromSpotPct,
  formatChangePct,
  optionsSnapshot,
  parseSymbolInput,
  strikeWindow,
} from "./widget-math";

const DEFAULT_UNDERLIER = ["SPY"] as const;
const PROFILE_HALF_WIDTH = 12;

/** Shared underlier (per viewer). Returns null when the stored value is empty. */
function useUnderlier(): [string | null, (next: string) => void] {
  const [list, setList] = useSymbolList("options-underlier", DEFAULT_UNDERLIER);
  const underlier = list[0] ?? null;
  return [underlier, (next) => setList([next])];
}

function UnderlierPicker({
  value,
  onChange,
}: {
  value: string | null;
  onChange: (next: string) => void;
}) {
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const sym = parseSymbolInput(draft);
    if (!sym) {
      setError("Enter an underlier such as SPY.");
      return;
    }
    setError(null);
    setDraft("");
    onChange(sym);
  };
  return (
    <div className="wgt__underlier">
      <form onSubmit={submit} aria-label="Options underlier">
        <label className="wgt__sr" htmlFor="omon-underlier-input">
          Underlier
        </label>
        <input
          id="omon-underlier-input"
          className="wgt__input"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={value ?? "Underlier"}
          autoComplete="off"
          spellCheck={false}
          maxLength={16}
        />
        <button type="submit" className="wgt__btn">
          Set
        </button>
      </form>
      {error ? (
        <p className="wgt__error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** Loads the OMON payload for the shared underlier and refetches on global refresh. */
function useOmon(underlier: string | null) {
  const epoch = useHomeRefreshEpoch();
  const result = useFunction<unknown>({
    code: "OMON",
    symbol: underlier ?? undefined,
    enabled: underlier != null,
  });
  const { refetch } = result;
  useEffect(() => {
    if (epoch === 0) return;
    refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- epoch is the trigger
  }, [epoch]);
  return result;
}

function payloadOf(data: unknown): Record<string, unknown> {
  return data && typeof data === "object" && !Array.isArray(data)
    ? (data as Record<string, unknown>)
    : {};
}

function fmtRatio(v: number | null): string {
  return v == null ? "—" : v.toFixed(2);
}

function fmtPctIv(v: number | null): string {
  return v == null ? "—" : `${(v * 100).toFixed(1)}%`;
}

export function OptionsSnapshotTile() {
  const [underlier, setUnderlier] = useUnderlier();
  const { state, data, error } = useOmon(underlier);
  const payload = payloadOf(data?.data);
  const snap = optionsSnapshot(payload);
  const status = typeof payload.status === "string" ? payload.status : null;
  const reason = typeof payload.reason === "string" ? payload.reason : null;
  const source = data?.sources?.length ? data.sources.join(", ") : "OMON (option chain)";
  const asOf = typeof data?.metadata?.as_of === "string" ? data.metadata.as_of : null;
  const loadingText =
    state === "loading" || state === "idle" ? "Loading option chain" : null;

  return (
    <div className="wgt" data-testid="widget-options-snapshot">
      <UnderlierPicker value={underlier} onChange={setUnderlier} />
      {underlier == null ? (
        <Empty title="No underlier" body="Set an underlier to see its option snapshot." />
      ) : state === "error" ? (
        <Empty
          title="Option chain unavailable"
          body={error?.message ?? "The provider did not answer."}
        />
      ) : loadingText ? (
        <p className="wgt__muted">{loadingText}</p>
      ) : status && status !== "ok" ? (
        <Empty
          title={`Chain ${status}`}
          body={reason ?? "No usable chain for this underlier."}
        />
      ) : (
        <div className="wgt__stats" data-testid="options-stats">
          <StatCell
            label="Put/call (OI)"
            value={fmtRatio(snap.pcrOi)}
            testId="options-pcr"
          />
          <StatCell
            label="Max pain"
            value={fmtStrike(snap.maxPain)}
            testId="options-max-pain"
          />
          <StatCell
            label="Max pain vs spot"
            value={formatChangePct(distanceFromSpotPct(snap.maxPain, snap.spot))}
            testId="options-max-pain-distance"
          />
          <StatCell label="ATM IV" value={fmtPctIv(snap.atmIv)} testId="options-atm-iv" />
          <StatCell label="Spot" value={fmtStrike(snap.spot)} testId="options-spot" />
          <StatCell label="Expiry" value={snap.expiry ?? "—"} testId="options-expiry" />
        </div>
      )}
      <TileFooter
        source={`${source} (underlier ${underlier ?? "—"})`}
        asOf={asOf ?? "provider timestamp missing"}
      />
    </div>
  );
}

export function MaxPainOiTile() {
  const [underlier, setUnderlier] = useUnderlier();
  const { state, data, error } = useOmon(underlier);
  const payload = payloadOf(data?.data);
  const snap = optionsSnapshot(payload);
  const rows = useMemo(
    () => (Array.isArray(payload.rows) ? (payload.rows as ChainRow[]) : []),
    [payload.rows],
  );
  const windowed = useMemo(
    () => strikeWindow(rows, snap.atmStrike, PROFILE_HALF_WIDTH),
    [rows, snap.atmStrike],
  );
  const source = data?.sources?.length ? data.sources.join(", ") : "OMON (option chain)";
  const asOf = typeof data?.metadata?.as_of === "string" ? data.metadata.as_of : null;
  const status = typeof payload.status === "string" ? payload.status : null;

  return (
    <div className="wgt" data-testid="widget-max-pain-oi">
      <UnderlierPicker value={underlier} onChange={setUnderlier} />
      {underlier == null ? (
        <Empty
          title="No underlier"
          body="Set an underlier to see its open-interest profile."
        />
      ) : state === "error" ? (
        <Empty
          title="Option chain unavailable"
          body={error?.message ?? "The provider did not answer."}
        />
      ) : state === "loading" || state === "idle" ? (
        <p className="wgt__muted">Loading open interest</p>
      ) : windowed.length === 0 ? (
        <Empty
          title="No open interest rows"
          body={
            status && status !== "ok"
              ? `Chain ${status}.`
              : "The chain has no strikes to plot."
          }
        />
      ) : (
        <>
          <div className="wgt__stats">
            <StatCell
              label="Max pain"
              value={fmtStrike(snap.maxPain)}
              testId="maxpain-strike"
            />
            <StatCell label="ATM" value={fmtStrike(snap.atmStrike)} />
          </div>
          <OiProfileChart
            rows={windowed}
            spot={snap.spot}
            atmStrike={snap.atmStrike}
            maxPainStrike={snap.maxPain}
            onPickStrike={() => undefined}
            source={source}
            asOf={asOf}
          />
        </>
      )}
      <TileFooter
        source={source}
        asOf={asOf ?? "provider timestamp missing"}
        note={`${PROFILE_HALF_WIDTH} strikes either side of ATM`}
      />
    </div>
  );
}
