/**
 * DEXP — Data Explorer. Official macro series from ten sources, one normalised
 * shape, up to six series on one chart.
 *
 * Data: the DEXP function (modes fetch, presets, providers, search, datasets).
 * Each selected series is fetched by its own loader so one slow or missing
 * source never blocks the others. Browse runs through the DBnomics tree
 * (provider -> dataset -> series); other sources are reached by search, a
 * preset, or a series id.
 *
 * Honesty rules: a gap is shown as "—" and never plotted as zero; every panel
 * names its source and the date of the latest observation; a provider failure
 * is shown with its named state (key_missing, rate_limited, ...) and the next
 * action from the backend. Saved sets and the last selection live in this
 * browser only.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  Empty,
  Pane,
  PaneBody,
  PaneFooter,
  PaneHeader,
  Skeleton,
  StatCard,
  StatusDivider,
  StatusSection,
  Tabs,
} from "@/design-system";
import { useFunction } from "@/lib/useFunction";
import { formatMissing } from "@/lib/format";
import { TimeSeriesChart, Segmented, downloadCsv, fileSlug, type TsSeries } from "@/viz";
import { SegmentedControl } from "./function-controls";
import { usePersistentOption, usePersistentString } from "./function-control-state";
import type { FunctionPaneProps } from "./registry-types";
import {
  COUNTRY_PROVIDERS,
  MAX_SERIES,
  PROVIDER_CODES,
  PROVIDER_FALLBACK_LABELS,
  RANGE_OPTIONS,
  SEARCHABLE_PROVIDERS,
  addSeries,
  planAxes,
  changeRows,
  formatCardValue,
  formatPercentPoints,
  formatSignedNumber,
  makeSeriesRef,
  parseSavedSets,
  parseSelection,
  removeSeries,
  serialiseSavedSets,
  serialiseSelection,
  toTsPoints,
  type DexpCard,
  type DexpObservation,
  type DexpProvider,
  type DexpRange,
  type DexpSeriesRef,
  type SavedSet,
  EUROSTAT_FREQS,
  EUROSTAT_GEOS,
  STATCAN_REGIONS,
  resolvePresetTarget,
  withEurostatSelection,
} from "./DEXP-math";
import { chooseNormalize } from "./series-overlays";
import {
  recessionNote,
  SELECTION_CSV_HEADER,
  selectionCsvRows,
  type DexpRecessions,
  type SelectionSeries,
} from "./DEXP-math";
import { recessionBands } from "./ECST-model";
import { buildTsvRow, copyTextToClipboard } from "@/design-system/clipboard";
import "./DEXP.css";
import {
  clearExplorerHandoff,
  EXPLORER_HANDOFF_EVENT,
  peekExplorerHandoff,
} from "@/lib/explorer-handoff";

const SELECTION_KEY = "showme.dexp-selection";
const SETS_KEY = "showme.dexp-sets";
const TABLE_LIMIT = 250;

interface ProviderRow {
  code: string;
  label: string;
  key_env?: string | null;
  key_required?: boolean;
  key_present?: boolean;
  searchable?: boolean;
}

interface ProvidersPayload {
  providers?: ProviderRow[];
}

interface PresetRow {
  key: string;
  group: string;
  label: string;
  provider: string;
  series_id: string;
  unit?: string | null;
  options?: { country?: string; filters?: string; province_vectors?: Record<string, string> };
}

interface PresetsPayload {
  presets?: PresetRow[];
}

interface SearchRow {
  id?: string;
  title?: string;
  provider?: string;
  dataset?: string;
  series_id?: string;
  frequency?: string | null;
  unit?: string | null;
}

interface SearchPayload {
  data_state?: string;
  reason?: string | null;
  results?: SearchRow[];
  source?: string | null;
  next_actions?: string[];
  note?: string | null;
  truncated?: boolean;
}

interface CountryRow {
  iso3: string;
  iso2?: string | null;
  name: string;
  region?: string | null;
  income_level?: string | null;
  aggregate?: boolean;
}

interface CountriesPayload {
  data_state?: string;
  reason?: string | null;
  results?: CountryRow[];
  truncated?: boolean;
  source?: string | null;
}

interface RankPayload {
  data_state?: string;
  reason?: string | null;
  country?: string;
  latest?: { date?: string; year?: string; value?: number | null; unit?: string | null } | null;
  rank?: number | null;
  of?: number | null;
  order?: string;
  as_of?: string | null;
  source?: string | null;
  next_actions?: string[];
}

interface DatasetsPayload {
  truncated?: boolean;
  level?: "providers" | "datasets" | "series";
  rows?: Record<string, unknown>[];
  data_state?: string;
  reason?: string | null;
  next_actions?: string[];
  source?: string | null;
}

interface FetchPayload {
  data_state?: string;
  reason?: string | null;
  source?: string | null;
  source_mode?: string;
  as_of?: string | null;
  series?: {
    id?: string;
    title?: string;
    unit?: string | null;
    frequency?: string | null;
    source?: string | null;
    observations: DexpObservation[];
  } | null;
  cards?: DexpCard[];
  recessions?: DexpRecessions | null;
  dropped_rows?: number;
  next_actions?: string[];
}

type SlotStatus = "loading" | "ok" | "unavailable";

interface SlotLoad {
  status: SlotStatus;
  payload?: FetchPayload;
  dataState: string | null;
  reason: string;
  nextAction: string | null;
}

const LOADING: SlotLoad = {
  status: "loading",
  dataState: null,
  reason: "",
  nextAction: null,
};

/** Maps a useFunction answer for one series to the slot status shown in the pane. */
function toSlotLoad(
  state: string,
  payload: FetchPayload | undefined,
  error: { message?: string } | Error | null | undefined,
): SlotLoad {
  if (!payload) {
    if (state === "error") {
      return {
        status: "unavailable",
        dataState: "provider_unavailable",
        reason: error?.message ?? "The function call failed",
        nextAction: null,
      };
    }
    return LOADING;
  }
  const dataState = payload.data_state ?? "ok";
  if (payload.series && dataState === "ok") {
    return { status: "ok", payload, dataState, reason: "", nextAction: null };
  }
  return {
    status: "unavailable",
    payload,
    dataState,
    reason: payload.reason ?? "No data for this series",
    nextAction: payload.next_actions?.[0] ?? null,
  };
}

function sameLoad(a: SlotLoad | undefined, b: SlotLoad): boolean {
  return (
    a !== undefined &&
    a.status === b.status &&
    a.payload === b.payload &&
    a.dataState === b.dataState &&
    a.reason === b.reason &&
    a.nextAction === b.nextAction
  );
}

/**
 * Request params for one series. Shading off is sent as `recessions: "off"`, so the backend
 * skips the USREC read; shading on is the backend default and is not sent.
 */
function fetchParams(
  ref: DexpSeriesRef,
  range: DexpRange,
  recessionsOn: boolean,
): Record<string, unknown> {
  const params: Record<string, unknown> = {
    mode: "fetch",
    provider: ref.provider,
    series_id: ref.seriesId,
    date_range: range,
  };
  if (ref.country) params.country = ref.country;
  if (ref.filters) params.filters = ref.filters;
  if (!recessionsOn) params.recessions = "off";
  return params;
}

/** One hidden loader per selected series, so each source resolves on its own. */
function SeriesLoader({
  code,
  reference,
  range,
  recessionsOn,
  onResult,
}: {
  code: string;
  reference: DexpSeriesRef;
  range: DexpRange;
  recessionsOn: boolean;
  onResult: (key: string, load: SlotLoad) => void;
}) {
  const params = useMemo(
    () => fetchParams(reference, range, recessionsOn),
    [reference, range, recessionsOn],
  );
  const { state, data, error } = useFunction<FetchPayload>({ code, params });
  const payload = data?.data as FetchPayload | undefined;
  useEffect(() => {
    onResult(reference.key, toSlotLoad(state, payload, error));
  }, [reference.key, state, payload, error, onResult]);
  return null;
}

function useDebounced<T>(value: T, ms: number): T {
  const [current, setCurrent] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => setCurrent(value), ms);
    return () => window.clearTimeout(id);
  }, [value, ms]);
  return current;
}

/** Adds the series another pane queued for the explorer (see explorer-handoff). */
function applyExplorerHandoff(list: DexpSeriesRef[]): DexpSeriesRef[] {
  const handoff = peekExplorerHandoff();
  const ref = handoff
    ? makeSeriesRef({
        provider: handoff.provider,
        seriesId: handoff.seriesId,
        label: handoff.label,
        unit: handoff.unit,
      })
    : null;
  return ref ? addSeries(list, ref).list : list;
}

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage can be blocked; the pane still works without it */
  }
}

type BrowserTab = "search" | "browse" | "presets" | "sets";
const BROWSER_TABS: { id: BrowserTab; label: string }[] = [
  { id: "search", label: "Search" },
  { id: "browse", label: "Browse" },
  { id: "presets", label: "Presets" },
  { id: "sets", label: "Saved sets" },
];
const BROWSER_TAB_IDS = BROWSER_TABS.map((t) => t.id);
const RANGE_IDS = [...RANGE_OPTIONS];
/** Countries listed under the country search; the rest are reached by typing more. */
const COUNTRY_SHOW = 12;
/** Debounce for the country search box, in milliseconds. */
const COUNTRY_DEBOUNCE_MS = 300;
const DUAL_IDS = ["on", "off"] as const;
type DualMode = (typeof DUAL_IDS)[number];

const DEXP_TABLE_HINT: Record<string, string> = {
  dbnomics: "PROVIDER/DATASET/SERIES, for example IMF/IFS/M.US.PCPI_IX",
  ecb: "FLOW/KEY, for example FM/B.U2.EUR.4F.KR.DFR.LEV",
  worldbank: "Indicator code, for example NY.GDP.MKTP.CD (choose a country above)",
  eurostat: "Dataset code, for example une_rt_m (set Filters below)",
  bls: "Series id, for example LNS14000000",
  fred: "FRED series id, for example DGS10",
  ons: "ONS series id, for example LMSUNEP",
  statcan: "Vector id, for example v41690914",
  bcb: "SGS series number, for example 11",
  eia: "EIA series id, for example NG.RNGC1.D.US-1.A",
  ilostat: "DATAFLOW/KEY, for example DF_UNE_DEAP_SEX_AGE_RT/{area}.A.UNE_DEAP_RT.SEX_T.AGE_YTHADULT_YGE15 (set Country below)",
  unesco: "UIS indicator, for example CR.1 (set Country below)",
  owid: "Grapher slug, for example life-expectancy (Country is the entity code, OWID_WRL for the world)",
  wto: "INDICATOR/REPORTER, for example HS_M_0010/840 (needs WTO_API_KEY)",
};

const RECESSION_OPTIONS = [
  { value: "on", label: "On", title: "Shade US recession periods (FRED USREC)" },
  { value: "off", label: "Off", title: "Hide recession shading" },
];
const RECESSION_IDS = RECESSION_OPTIONS.map((o) => o.value);

export function DEXP({ code }: FunctionPaneProps) {
  const [range, setRange] = usePersistentOption<DexpRange>(
    "showme.dexp-range",
    RANGE_IDS,
    "10Y",
  );
  const [dual, setDual] = usePersistentOption<DualMode>("showme.dexp-dual", DUAL_IDS, "on");
  const [provider, setProvider] = usePersistentOption<DexpProvider>(
    "showme.dexp-provider",
    PROVIDER_CODES,
    "dbnomics",
  );
  const [tab, setTab] = usePersistentOption<BrowserTab>(
    "showme.dexp-tab",
    BROWSER_TAB_IDS,
    "search",
  );
  const [countryText, setCountryText] = usePersistentString("showme.dexp-country", "USA");
  const [countryQuery, setCountryQuery] = useState("");
  const [filtersText, setFiltersText] = usePersistentString("showme.dexp-filters", "");
  const [euGeo, setEuGeo] = usePersistentString("showme.dexp-eu-geo", "");
  const [euFreq, setEuFreq] = usePersistentString("showme.dexp-eu-freq", "");
  const [statRegion, setStatRegion] = usePersistentString("showme.dexp-statcan-region", "Canada");
  const presetSelection = { eurostatGeo: euGeo, eurostatFreq: euFreq, statcanRegion: statRegion };

  const [recessionChoice, setRecessionChoice] = usePersistentOption<string>(
    "showme.dexp-recessions",
    RECESSION_IDS,
    "on",
  );
  const [slots, setSlots] = useState<DexpSeriesRef[]>(() =>
    applyExplorerHandoff(parseSelection(readStorage(SELECTION_KEY))),
  );
  const [focus, setFocus] = useState<string | null>(null);
  const [loads, setLoads] = useState<Record<string, SlotLoad>>({});
  const [notice, setNotice] = useState<string | null>(null);

  const [query, setQuery] = useState("");
  // "/" focuses the series search: the request counter re-runs the focus effect after the tab switches.
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [searchFocusRequest, setSearchFocusRequest] = useState(0);
  const [seriesIdText, setSeriesIdText] = useState("");
  const [ecbPick, setEcbPick] = useState("");
  const [dbnProvider, setDbnProvider] = useState("");
  const [dbnDataset, setDbnDataset] = useState("");
  const [sets, setSets] = useState<SavedSet[]>(() => parseSavedSets(readStorage(SETS_KEY)));
  const [setName, setSetName] = useState("");

  useEffect(() => {
    clearExplorerHandoff();
  }, []);
  // An Explorer that is already open takes a hand-off queued while it is mounted (the
  // initial state only reads it on mount).
  useEffect(() => {
    const onHandoff = () => {
      setSlots((prev) => {
        const next = applyExplorerHandoff(prev);
        if (next !== prev) clearExplorerHandoff();
        return next;
      });
    };
    window.addEventListener(EXPLORER_HANDOFF_EVENT, onHandoff);
    return () => window.removeEventListener(EXPLORER_HANDOFF_EVENT, onHandoff);
  }, []);
  useEffect(() => {
    writeStorage(SELECTION_KEY, serialiseSelection(slots));
  }, [slots]);
  useEffect(() => {
    writeStorage(SETS_KEY, serialiseSavedSets(sets));
  }, [sets]);

  const onResult = useCallback((key: string, load: SlotLoad) => {
    setLoads((prev) => (sameLoad(prev[key], load) ? prev : { ...prev, [key]: load }));
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))
      ) {
        return;
      }
      event.preventDefault();
      setTab("search");
      setSearchFocusRequest((n) => n + 1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setTab]);
  useEffect(() => {
    if (searchFocusRequest === 0 || tab !== "search") return;
    searchInputRef.current?.focus();
  }, [searchFocusRequest, tab]);

  const debouncedQuery = useDebounced(query.trim(), 350);
  const providersQ = useFunction<ProvidersPayload>({ code, params: { mode: "providers" } });
  const presetsQ = useFunction<PresetsPayload>({ code, params: { mode: "presets" } });
  const searchEnabled =
    tab === "search" &&
    debouncedQuery.length >= 2 &&
    SEARCHABLE_PROVIDERS.includes(provider);
  const searchQ = useFunction<SearchPayload>({
    code,
    enabled: searchEnabled,
    params: { mode: "search", provider, query: debouncedQuery },
  });
  const browseEnabled = tab === "browse" && provider === "dbnomics";
  const datasetsParams: Record<string, unknown> = { mode: "datasets" };
  if (dbnProvider) datasetsParams.dbn_provider = dbnProvider;
  if (dbnDataset) datasetsParams.dbn_dataset = dbnDataset;
  const datasetsQ = useFunction<DatasetsPayload>({
    code,
    enabled: browseEnabled,
    params: datasetsParams,
  });

  const providerRows: ProviderRow[] = useMemo(() => {
    const live = providersQ.data?.data?.providers;
    if (live && live.length > 0) return live;
    return PROVIDER_CODES.map((c) => ({ code: c, label: PROVIDER_FALLBACK_LABELS[c] }));
  }, [providersQ.data]);
  const activeProvider = providerRows.find((p) => p.code === provider);
  const searchable = SEARCHABLE_PROVIDERS.includes(provider);

  const focusKey = slots.some((s) => s.key === focus) ? focus : (slots[0]?.key ?? null);
  const loadOf = (key: string): SlotLoad => loads[key] ?? LOADING;

  const okRefs = slots.filter((s) => loadOf(s.key).status === "ok");
  const axisPlan = planAxes(
    okRefs.map((s) => ({
      key: s.key,
      unit: loadOf(s.key).payload?.series?.unit ?? s.unit,
    })),
    dual === "on",
  );
  const axisOf = axisPlan.axes;
  const chartSeries: TsSeries[] = okRefs.map((s) => {
    // The unit rides in the legend label so a scaled value is never read unitless.
    const unit = loadOf(s.key).payload?.series?.unit ?? s.unit;
    return {
      id: s.key,
      label: unit ? `${s.label} (${unit})` : s.label,
      points: toTsPoints(loadOf(s.key).payload?.series?.observations),
      axis: axisOf[s.key] ?? "left",
      unit: unit || undefined,
      source: loadOf(s.key).payload?.source ?? loadOf(s.key).payload?.series?.source ?? undefined,
    };
  });
  // Same index-100 rule as ECST: two or more series on the right axis rebase to 100.
  const normalize = chooseNormalize(chartSeries);

  const focusLoad = focusKey ? loadOf(focusKey) : LOADING;
  const focusRef = slots.find((s) => s.key === focusKey) ?? null;
  const focusPayload = focusLoad.payload;
  const focusCards = focusPayload?.cards ?? [];
  const cardByKey = (key: string) => focusCards.find((c) => c.key === key);
  const focusUnit = focusPayload?.series?.unit ?? focusRef?.unit ?? null;
  const focusObservations = focusPayload?.series?.observations;
  const tableRows = useMemo(() => changeRows(focusObservations ?? []), [focusObservations]);

  const sourceNames = Array.from(
    new Set(
      okRefs
        .map((s) => loadOf(s.key).payload?.source ?? loadOf(s.key).payload?.series?.source)
        .filter(Boolean),
    ),
  ) as string[];
  const asOf =
    okRefs
      .map((s) => loadOf(s.key).payload?.as_of ?? null)
      .filter((d): d is string => Boolean(d))
      .sort()
      .pop() ?? null;
  const allCache =
    okRefs.length > 0 &&
    okRefs.every((s) => loadOf(s.key).payload?.source_mode === "cache");

  const recessionsOn = recessionChoice === "on";
  const focusRecessions = focusPayload?.recessions ?? null;
  const shadingBands =
    recessionsOn && focusRecessions?.status === "ok" ? recessionBands(focusRecessions.periods) : [];
  const selectionItems: SelectionSeries[] = okRefs.map((s) => {
    const load = loadOf(s.key);
    return {
      label: s.label,
      provider: s.provider,
      seriesId: s.seriesId,
      unit: load.payload?.series?.unit ?? s.unit ?? null,
      source: load.payload?.source ?? load.payload?.series?.source ?? null,
      asOf: load.payload?.as_of ?? null,
      observations: load.payload?.series?.observations ?? [],
    };
  });
  const selectionProvenance = {
    source: sourceNames.join(" · ") || null,
    asOf,
    note: `window ${range}; one row per observation; a blank value is a gap, never zero`,
  };
  const exportSelection = () => {
    downloadCsv(
      fileSlug("dexp", "selection", range),
      [...SELECTION_CSV_HEADER],
      selectionCsvRows(selectionItems),
      selectionProvenance,
    );
  };
  const copySelection = () => {
    const lines = [SELECTION_CSV_HEADER.join("\t"), ...selectionCsvRows(selectionItems).map((r) => buildTsvRow(r))];
    copyTextToClipboard(lines.join("\n"));
  };
  const chartControls = (
    <span style={{ display: "inline-flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
      <SegmentedControl
        label="RECESSIONS"
        value={recessionChoice}
        options={RECESSION_OPTIONS}
        onChange={(next) => setRecessionChoice(next)}
        title="Recession shading"
      />
      <button type="button" className="btn" disabled={selectionItems.length === 0} onClick={exportSelection}>
        Export selection CSV
      </button>
      <button type="button" className="btn" disabled={selectionItems.length === 0} onClick={copySelection}>
        Copy selection
      </button>
    </span>
  );

  const addRef = (ref: DexpSeriesRef | null) => {
    if (!ref) {
      setNotice("Enter a provider and a series id.");
      return;
    }
    const next = addSeries(slots, ref);
    setSlots(next.list);
    if (next.outcome === "added") {
      setFocus(ref.key);
      setNotice(null);
    } else if (next.outcome === "duplicate") {
      setNotice(`${ref.label} is already selected.`);
    } else {
      setNotice(`${MAX_SERIES} series is the limit. Remove one to add ${ref.label}.`);
    }
  };

  const removeKey = (key: string) => {
    setSlots((prev) => removeSeries(prev, key));
    setNotice(null);
  };

  const addPreset = (preset: PresetRow) => {
    const target = resolvePresetTarget(preset, presetSelection);
    if (!target) {
      setNotice(`${preset.label} has no series for ${statRegion}.`);
      return;
    }
    addRef(
      makeSeriesRef({
        provider: preset.provider,
        seriesId: target.seriesId,
        label: target.label,
        unit: preset.unit ?? null,
        country: target.country,
        filters: target.filters,
      }),
    );
  };

  const addFromSearch = (row: SearchRow) => {
    // A row names its own source: FRED's fallback rows are DBnomics mirror paths.
    const rowProvider =
      row.provider && SEARCHABLE_PROVIDERS.includes(row.provider) ? row.provider : provider;
    const seriesId =
      rowProvider === "dbnomics" ? (row.id ?? "") : (row.series_id ?? row.id ?? "");
    addRef(
      makeSeriesRef({
        provider: rowProvider,
        seriesId,
        label: row.title ?? seriesId,
        unit: row.unit ?? null,
        country: COUNTRY_PROVIDERS.includes(rowProvider) ? countryText : null,
      }),
    );
  };

  const submitSeriesId = (event: FormEvent) => {
    event.preventDefault();
    addRef(
      makeSeriesRef({
        provider,
        seriesId: seriesIdText,
        label: seriesIdText.trim(),
        country: COUNTRY_PROVIDERS.includes(provider) ? countryText : null,
        filters:
          provider === "eurostat"
            ? withEurostatSelection(filtersText, { geo: euGeo, freq: euFreq })
            : null,
      }),
    );
    setSeriesIdText("");
  };

  const saveSet = (event: FormEvent) => {
    event.preventDefault();
    const name = setName.trim();
    if (!name || slots.length === 0) return;
    const next: SavedSet = {
      name,
      range,
      series: slots.map(({ provider: p, seriesId, label, unit, country, filters }) => ({
        provider: p,
        seriesId,
        label,
        unit,
        country,
        filters,
      })),
    };
    setSets((prev) => [...prev.filter((s) => s.name !== name), next]);
    setSetName("");
  };

  const loadSet = (set: SavedSet) => {
    const refs: DexpSeriesRef[] = [];
    for (const item of set.series) {
      const ref = makeSeriesRef(item);
      if (!ref) continue;
      const result = addSeries(refs, ref);
      if (result.outcome === "added") refs.push(ref);
    }
    setSlots(refs);
    setRange(set.range);
    setFocus(refs[0]?.key ?? null);
    setNotice(null);
  };

  const presets = useMemo(() => presetsQ.data?.data?.presets ?? [], [presetsQ.data]);
  const ecbPresets = useMemo(() => presets.filter((p) => p.provider === "ecb"), [presets]);
  const presetGroups = useMemo(() => {
    const groups = new Map<string, PresetRow[]>();
    for (const preset of presets) {
      const list = groups.get(preset.group) ?? [];
      list.push(preset);
      groups.set(preset.group, list);
    }
    return Array.from(groups.entries());
  }, [presets]);

  const datasetsPayload = datasetsQ.data?.data;
  const datasetRows = datasetsPayload?.rows ?? [];
  const datasetLevel = datasetsPayload?.level ?? "providers";
  const atLimit = slots.length >= MAX_SERIES;

  const searchRows = searchQ.data?.data?.results ?? [];
  const searchReason = searchQ.data?.data?.reason ?? null;

  const debouncedCountryQuery = useDebounced(countryQuery.trim(), COUNTRY_DEBOUNCE_MS);
  const countriesQ = useFunction<CountriesPayload>({
    code,
    enabled: provider === "worldbank",
    params: { mode: "countries", query: debouncedCountryQuery },
  });
  const countryRows = countriesQ.data?.data?.results ?? [];
  const selectedCountry = countryRows.find((row) => row.iso3 === countryText) ?? null;

  // The first World Bank series in the selection carries the latest-value and rank card.
  const firstWbRef = slots.find((s) => s.provider === "worldbank") ?? null;
  const rankQ = useFunction<RankPayload>({
    code,
    enabled: firstWbRef !== null,
    params: firstWbRef
      ? {
          mode: "rank",
          series_id: firstWbRef.seriesId,
          country: firstWbRef.country ?? "",
          date_range: range,
        }
      : { mode: "rank" },
  });
  const rankData = rankQ.data?.data;

  const body = (
    <div className="dexp-body">
      <section className="dexp-browser" aria-label="Series browser">
        <label className="dexp-field">
          <span className="dexp-field__label">Source</span>
          <select
            value={provider}
            onChange={(e) => {
              setProvider(e.target.value as DexpProvider);
              setDbnProvider("");
              setDbnDataset("");
              setNotice(null);
            }}
            aria-label="Data source"
          >
            {providerRows.map((p) => (
              <option key={p.code} value={p.code}>
                {p.label}
                {p.key_required && !p.key_present ? " (key needed)" : ""}
              </option>
            ))}
          </select>
        </label>

        {provider === "worldbank" ? (
          <div className="dexp-countries">
            <label className="dexp-field">
              <span className="dexp-field__label">Country</span>
              <input
                type="search"
                value={countryQuery}
                onChange={(e) => setCountryQuery(e.target.value)}
                placeholder="Name or ISO3, for example Germany or DEU"
                aria-label="Search World Bank countries"
              />
            </label>
            <p className="dexp-hint" aria-live="polite">
              Selected: <strong>{selectedCountry?.name ?? countryText}</strong>{" "}
              <span className="dexp-row__meta">{countryText}</span>
            </p>
            {countriesQ.state === "loading" ? <Skeleton height={18} /> : null}
            {countriesQ.state === "error" ? (
              <p className="dexp-state" role="status">
                Country list failed: {countriesQ.error?.message ?? "unknown error"}. The selected
                code {countryText} still applies.
              </p>
            ) : null}
            {countriesQ.data && countryRows.length === 0 ? (
              <p className="dexp-state" role="status">
                {countriesQ.data.data?.reason ?? "No country matched."}
              </p>
            ) : null}
            <ul className="dexp-list" aria-label="World Bank countries">
              {countryRows.slice(0, COUNTRY_SHOW).map((row) => (
                <li key={row.iso3} className="dexp-row">
                  <button
                    type="button"
                    className="dexp-row__button"
                    aria-pressed={row.iso3 === countryText}
                    aria-label={`Use ${row.name} (${row.iso3})`}
                    onClick={() => setCountryText(row.iso3)}
                  >
                    <span className="dexp-row__title">{row.name}</span>
                    <span className="dexp-row__meta">
                      {[row.iso3, row.region, row.income_level].filter(Boolean).join(" · ")}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            {countryRows.length > COUNTRY_SHOW ? (
              <p className="dexp-hint">
                Showing {COUNTRY_SHOW} of {countryRows.length} countries. Type more of the name to
                narrow the list.
              </p>
            ) : null}
          </div>
        ) : COUNTRY_PROVIDERS.includes(provider) ? (
          <label className="dexp-field">
            <span className="dexp-field__label">Country (ISO3)</span>
            <input
              value={countryText}
              onChange={(e) => setCountryText(e.target.value.toUpperCase().slice(0, 3))}
              maxLength={3}
              aria-label="Country code (ISO3)"
            />
          </label>
        ) : null}
        {provider === "eurostat" ? (
          <label className="dexp-field">
            <span className="dexp-field__label">Filters</span>
            <input
              value={filtersText}
              onChange={(e) => setFiltersText(e.target.value)}
              placeholder="geo=EA20,unit=PC_ACT"
              aria-label="Eurostat dimension filters"
            />
          </label>
        ) : null}
        {provider === "eurostat" ? (
          <>
            <label className="dexp-field">
              <span className="dexp-field__label">Country</span>
              <select
                value={euGeo}
                onChange={(e) => setEuGeo(e.target.value)}
                aria-label="Eurostat country"
              >
                <option value="">Per preset or filters</option>
                {EUROSTAT_GEOS.map((g) => (
                  <option key={g.code} value={g.code}>
                    {g.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="dexp-field">
              <span className="dexp-field__label">Frequency</span>
              <select
                value={euFreq}
                onChange={(e) => setEuFreq(e.target.value)}
                aria-label="Eurostat frequency"
              >
                <option value="">Dataset default</option>
                {EUROSTAT_FREQS.map((f) => (
                  <option key={f.code} value={f.code}>
                    {f.label}
                  </option>
                ))}
              </select>
            </label>
          </>
        ) : null}
        {provider === "ecb" && ecbPresets.length > 0 ? (
          <div className="dexp-field dexp-ecb-picker" role="group" aria-label="ECB series picker">
            <label className="dexp-field">
              <span className="dexp-field__label">ECB series</span>
              <select
                value={ecbPick}
                onChange={(e) => setEcbPick(e.target.value)}
                aria-label="ECB series"
              >
                <option value="">Choose a series</option>
                {ecbPresets.map((p) => (
                  <option key={p.key} value={p.key}>
                    {p.label}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="dexp-btn"
              disabled={atLimit || ecbPick === ""}
              onClick={() => {
                const preset = ecbPresets.find((p) => p.key === ecbPick);
                if (preset) addPreset(preset);
              }}
            >
              Add series
            </button>
            {ecbPick !== "" ? (
              <p className="dexp-hint">
                SDMX key: {ecbPresets.find((p) => p.key === ecbPick)?.series_id ?? ""}
              </p>
            ) : null}
          </div>
        ) : null}
        {provider === "statcan" ? (
          <label className="dexp-field">
            <span className="dexp-field__label">Region for presets</span>
            <select
              value={statRegion}
              onChange={(e) => setStatRegion(e.target.value)}
              aria-label="Statistics Canada region"
            >
              {STATCAN_REGIONS.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </label>
        ) : null}

        <Tabs
          variant="underline"
          ariaLabel="Browser section"
          items={BROWSER_TABS.map((t) => ({ id: t.id, label: t.label }))}
          active={tab}
          onChange={(id) => setTab(id as BrowserTab)}
        />

        {tab === "search" ? (
          <div className="dexp-panel">
            {searchable ? (
              <>
                <label className="dexp-field">
                  <span className="dexp-field__label">Search</span>
                  <input
                    ref={searchInputRef}
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={
                      provider === "statcan"
                        ? "table number and a word, e.g. 36-10-0104 Ontario"
                        : "unemployment, Selic, inflation (press /)"
                    }
                    aria-label="Search series"
                  />
                </label>
                {query.trim().length > 0 && query.trim().length < 2 ? (
                  <p className="dexp-hint">Type at least two characters.</p>
                ) : null}
                {searchEnabled && searchQ.state === "loading" ? (
                  <Skeleton height={18} />
                ) : null}
                {searchEnabled && searchQ.state === "error" ? (
                  <p className="dexp-state" role="status">
                    Search failed: {searchQ.error?.message ?? "unknown error"}
                  </p>
                ) : null}
                {searchEnabled && searchQ.data && searchRows.length === 0 ? (
                  <p className="dexp-state" role="status">
                    {searchReason ?? "No series matched."}
                  </p>
                ) : null}
                {searchEnabled && searchQ.data?.data?.note ? (
                  <p className="dexp-hint">{searchQ.data.data.note}</p>
                ) : null}
                {searchEnabled && searchQ.data?.data?.truncated ? (
                  <p className="dexp-hint">
                    Showing the first {searchRows.length} matches. Use more specific words
                    for the rest.
                  </p>
                ) : null}
                <ul className="dexp-list" aria-label="Search results">
                  {searchRows.map((row) => {
                    const id = row.id ?? row.series_id ?? row.title ?? "";
                    return (
                      <li key={`${id}-${row.dataset ?? ""}`} className="dexp-row">
                        <span className="dexp-row__main">
                          <span className="dexp-row__title">{row.title ?? id}</span>
                          <span className="dexp-row__meta">
                            {[
                              row.dataset,
                              row.series_id ?? row.id,
                              row.frequency,
                              row.unit || (row.provider === "worldbank" ? "unit not stated" : null),
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </span>
                        </span>
                        <button
                          type="button"
                          className="dexp-btn"
                          onClick={() => addFromSearch(row)}
                          disabled={atLimit}
                          aria-label={`Add ${row.title ?? id}`}
                        >
                          Add
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </>
            ) : (
              <p className="dexp-hint">
                Text search covers DBnomics, World Bank, FRED and Statistics Canada tables. For{" "}
                {activeProvider?.label ?? provider}, use a preset or enter a series id
                below.
              </p>
            )}

            <form className="dexp-idform" onSubmit={submitSeriesId}>
              <label className="dexp-field">
                <span className="dexp-field__label">Series id</span>
                <input
                  value={seriesIdText}
                  onChange={(e) => setSeriesIdText(e.target.value)}
                  placeholder={DEXP_TABLE_HINT[provider] ?? "Series id"}
                  aria-label="Series id"
                />
              </label>
              <button
                type="submit"
                className="dexp-btn"
                disabled={atLimit || seriesIdText.trim() === ""}
              >
                Add by id
              </button>
            </form>
          </div>
        ) : null}

        {tab === "browse" ? (
          <div className="dexp-panel">
            {provider !== "dbnomics" ? (
              <p className="dexp-hint">
                Browsing is available through DBnomics. Switch the source to DBnomics to
                walk providers, datasets and series.
              </p>
            ) : (
              <>
                <nav className="dexp-crumbs" aria-label="DBnomics location">
                  <button
                    type="button"
                    className="dexp-crumb"
                    onClick={() => {
                      setDbnProvider("");
                      setDbnDataset("");
                    }}
                    disabled={!dbnProvider}
                  >
                    DBnomics
                  </button>
                  {dbnProvider ? (
                    <button
                      type="button"
                      className="dexp-crumb"
                      onClick={() => setDbnDataset("")}
                      disabled={!dbnDataset}
                    >
                      {dbnProvider}
                    </button>
                  ) : null}
                  {dbnDataset ? (
                    <span className="dexp-crumb dexp-crumb--here">{dbnDataset}</span>
                  ) : null}
                </nav>
                {datasetsQ.state === "loading" || datasetsQ.state === "idle" ? (
                  <Skeleton height={18} />
                ) : null}
                {datasetsQ.state === "error" ? (
                  <p className="dexp-state" role="status">
                    Browse failed: {datasetsQ.error?.message ?? "unknown error"}
                  </p>
                ) : null}
                {datasetsPayload?.data_state &&
                datasetsPayload.data_state !== "ok" &&
                datasetsPayload.data_state !== "empty" ? (
                  <p className="dexp-state" role="status">
                    {datasetsPayload.reason ?? datasetsPayload.data_state}
                    {datasetsPayload.next_actions?.[0]
                      ? ` ${datasetsPayload.next_actions[0]}`
                      : ""}
                  </p>
                ) : null}
                {datasetsPayload && datasetRows.length === 0 ? (
                  <p className="dexp-state" role="status">
                    {datasetsPayload.reason ?? "Nothing here."}
                  </p>
                ) : null}
                {datasetsPayload?.truncated ? (
                  <p className="dexp-hint">
                    Showing the first {datasetRows.length} series of this dataset.
                  </p>
                ) : null}
                <ul className="dexp-list" aria-label={`DBnomics ${datasetLevel}`}>
                  {datasetLevel === "providers"
                    ? datasetRows.map((row) => {
                        const code = String(row.code ?? "");
                        return (
                          <li key={code} className="dexp-row">
                            <button
                              type="button"
                              className="dexp-row__button"
                              onClick={() => setDbnProvider(code)}
                            >
                              <span className="dexp-row__title">
                                {String(row.name ?? code)}
                              </span>
                              <span className="dexp-row__meta">{code}</span>
                            </button>
                          </li>
                        );
                      })
                    : null}
                  {datasetLevel === "datasets"
                    ? datasetRows.map((row) => {
                        const code = String(row.code ?? "");
                        return (
                          <li key={code} className="dexp-row">
                            <button
                              type="button"
                              className="dexp-row__button"
                              onClick={() => setDbnDataset(code)}
                            >
                              <span className="dexp-row__title">
                                {String(row.name ?? code)}
                              </span>
                              <span className="dexp-row__meta">{code}</span>
                            </button>
                          </li>
                        );
                      })
                    : null}
                  {datasetLevel === "series"
                    ? datasetRows.map((row) => {
                        const id = String(row.id ?? "");
                        const title = String(row.title ?? row.series_id ?? id);
                        return (
                          <li key={id} className="dexp-row">
                            <span className="dexp-row__main">
                              <span className="dexp-row__title">{title}</span>
                              <span className="dexp-row__meta">
                                {[row.series_id, row.frequency]
                                  .filter(Boolean)
                                  .map(String)
                                  .join(" · ")}
                              </span>
                            </span>
                            <button
                              type="button"
                              className="dexp-btn"
                              onClick={() =>
                                addRef(
                                  makeSeriesRef({
                                    provider: "dbnomics",
                                    seriesId: id,
                                    label: title,
                                  }),
                                )
                              }
                              disabled={atLimit}
                              aria-label={`Add ${title}`}
                            >
                              Add
                            </button>
                          </li>
                        );
                      })
                    : null}
                </ul>
              </>
            )}
          </div>
        ) : null}

        {tab === "presets" ? (
          <div className="dexp-panel">
            {presetsQ.state === "error" ? (
              <p className="dexp-state" role="status">
                Presets unavailable: {presetsQ.error?.message ?? "unknown error"}
              </p>
            ) : null}
            {presetGroups.map(([group, items]) => (
              <section key={group} className="dexp-group" aria-label={group}>
                <h3 className="dexp-group__title">{group}</h3>
                <ul className="dexp-list">
                  {items.map((preset) => {
                    // Same identity rule as the selection: a World Bank preset for another country is not this one.
                    const target = resolvePresetTarget(preset, presetSelection);
                    const presetKey = target
                      ? makeSeriesRef({
                          provider: preset.provider,
                          seriesId: target.seriesId,
                          country: target.country,
                          filters: target.filters,
                        })?.key
                      : undefined;
                    const selected = presetKey !== undefined && slots.some((s) => s.key === presetKey);
                    return (
                      <li key={preset.key} className="dexp-row">
                        <span className="dexp-row__main">
                          <span className="dexp-row__title">{target?.label ?? preset.label}</span>
                          <span className="dexp-row__meta">
                            {[preset.provider, target?.seriesId ?? preset.series_id, preset.unit]
                              .filter(Boolean)
                              .join(" · ")}
                          </span>
                        </span>
                        <button
                          type="button"
                          className="dexp-btn"
                          onClick={() => addPreset(preset)}
                          disabled={atLimit || selected || target === null}
                          aria-label={`Add ${target?.label ?? preset.label}`}
                        >
                          {target === null ? "No series" : selected ? "Added" : "Add"}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </section>
            ))}
          </div>
        ) : null}

        {tab === "sets" ? (
          <div className="dexp-panel">
            <form className="dexp-idform" onSubmit={saveSet}>
              <label className="dexp-field">
                <span className="dexp-field__label">Name this selection</span>
                <input
                  value={setName}
                  onChange={(e) => setSetName(e.target.value)}
                  maxLength={60}
                  aria-label="Saved set name"
                />
              </label>
              <button
                type="submit"
                className="dexp-btn"
                disabled={setName.trim() === "" || slots.length === 0}
              >
                Save set
              </button>
            </form>
            <p className="dexp-hint">
              Saved sets stay in this browser. Each one keeps its series and date range.
            </p>
            <ul className="dexp-list" aria-label="Saved sets">
              {sets.length === 0 ? <li className="dexp-hint">No saved sets yet.</li> : null}
              {sets.map((set) => (
                <li key={set.name} className="dexp-row">
                  <span className="dexp-row__main">
                    <span className="dexp-row__title">{set.name}</span>
                    <span className="dexp-row__meta">
                      {set.series.length} series · {set.range}
                    </span>
                  </span>
                  <button type="button" className="dexp-btn" onClick={() => loadSet(set)}>
                    Load
                  </button>
                  <button
                    type="button"
                    className="dexp-btn dexp-btn--quiet"
                    onClick={() =>
                      setSets((prev) => prev.filter((s) => s.name !== set.name))
                    }
                    aria-label={`Delete set ${set.name}`}
                  >
                    Delete
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </section>

      <section className="dexp-main" aria-label="Selected series">
        <div className="dexp-toolbar">
          <Segmented<DexpRange>
            ariaLabel="Date range"
            value={range}
            onChange={setRange}
            options={RANGE_OPTIONS.map((r) => ({ id: r, label: r === "MAX" ? "All" : r }))}
          />
          <SegmentedControl<DualMode>
            label="Axes"
            value={dual}
            options={[
              { value: "on", label: "Dual" },
              { value: "off", label: "Single" },
            ]}
            onChange={setDual}
            title="Dual axes: series in a different unit than the first one use a right axis"
          />
          <span className="dexp-count" aria-live="polite">
            {slots.length} of {MAX_SERIES} series
          </span>
        </div>

        {notice ? (
          <p className="dexp-state" role="status">
            {notice}
          </p>
        ) : null}

        {slots.length > 0 ? (
          <ul className="dexp-chips" aria-label="Selected series">
            {slots.map((s) => {
              const load = loadOf(s.key);
              const label =
                load.status === "ok"
                  ? ""
                  : load.status === "loading"
                    ? "loading"
                    : (load.dataState ?? "unavailable");
              return (
                <li key={s.key} className={`dexp-chip dexp-chip--${load.status}`}>
                  <button
                    type="button"
                    className="dexp-chip__name"
                    aria-pressed={s.key === focusKey}
                    onClick={() => setFocus(s.key)}
                  >
                    {s.label}
                  </button>
                  {label ? <span className="dexp-chip__state">{label}</span> : null}
                  <button
                    type="button"
                    className="dexp-chip__remove"
                    onClick={() => removeKey(s.key)}
                    aria-label={`Remove ${s.label}`}
                  >
                    ×
                  </button>
                </li>
              );
            })}
          </ul>
        ) : null}

        {slots.length === 0 ? (
          <Empty
            title="No series selected"
            body={`Search, browse DBnomics or start from a preset. Up to ${MAX_SERIES} series share one chart.`}
          />
        ) : null}

        {slots.length > 0 && okRefs.length === 0 ? (
          <div className="dexp-state-block" role="status">
            {slots.some((s) => loadOf(s.key).status === "loading") ? (
              <Skeleton height={220} />
            ) : (
              <>
                <p className="dexp-state">No series could be drawn.</p>
                <ul className="dexp-reasons">
                  {slots.map((s) => {
                    const load = loadOf(s.key);
                    return (
                      <li key={s.key}>
                        <strong>{s.label}:</strong>{" "}
                        {load.reason || load.dataState || "unavailable"}
                        {load.nextAction ? ` ${load.nextAction}` : ""}
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
          </div>
        ) : null}

        {firstWbRef ? (
          <div className="dexp-wb" aria-label="World Bank latest value and rank">
            <h3 className="dexp-table-title">World Bank · {firstWbRef.label}</h3>
            <div className="dexp-cards__grid">
              <StatCard
                label="Latest value"
                value={
                  rankData?.data_state === "ok"
                    ? formatCardValue(rankData.latest?.value, rankData.latest?.unit ?? null)
                    : formatMissing
                }
                caption={
                  rankData?.data_state === "ok"
                    ? `${rankData.country ?? firstWbRef.country} · ${rankData.latest?.year ?? "—"} · ${rankData.latest?.unit ?? "unit not stated"}`
                    : rankQ.state === "error"
                      ? (rankQ.error?.message ?? "rank unavailable")
                      : rankQ.state === "ok"
                        ? (rankData?.reason ?? "no value for this country")
                        : "loading"
                }
              />
              <StatCard
                label="Rank"
                value={
                  rankData?.data_state === "ok" && rankData.rank != null
                    ? `${rankData.rank} of ${rankData.of ?? "?"}`
                    : formatMissing
                }
                caption={
                  rankData?.data_state === "ok"
                    ? `among countries with a value in ${rankData.latest?.year ?? "the latest year"} · highest value is 1`
                    : "no rank yet"
                }
              />
            </div>
            {rankData?.source ? (
              <p className="dexp-hint">Source: {rankData.source}. Aggregates are not ranked.</p>
            ) : null}
          </div>
        ) : null}

        {okRefs.length > 0 ? (
          <>
            <div className="dexp-cards" aria-label="Latest values">
              {focusRef ? (
                <Segmented<string>
                  ariaLabel="Focus series for the cards and table"
                  value={focusKey ?? ""}
                  onChange={setFocus}
                  options={slots.map((s) => ({ id: s.key, label: s.label }))}
                />
              ) : null}
              <div className="dexp-cards__grid">
                <StatCard
                  label="Latest"
                  value={formatCardValue(cardByKey("latest")?.value, focusUnit)}
                  caption={
                    cardByKey("latest")?.as_of
                      ? `as of ${cardByKey("latest")?.as_of}`
                      : formatMissing
                  }
                />
                <StatCard
                  label="Change vs previous"
                  value={formatSignedNumber(cardByKey("change")?.value)}
                  caption={
                    cardByKey("change")?.as_of
                      ? `vs ${cardByKey("change")?.as_of}`
                      : "no previous value"
                  }
                />
                <StatCard
                  label="Change vs year earlier"
                  value={formatSignedNumber(cardByKey("yoy")?.value)}
                  caption={
                    cardByKey("yoy")?.as_of
                      ? `${formatPercentPoints(cardByKey("yoy")?.pct)} · vs ${cardByKey("yoy")?.as_of}`
                      : "no year-earlier value within 45 days"
                  }
                />
              </div>
            </div>

            <div className="dexp-chart">
              <TimeSeriesChart
                // TimeSeriesChart reads `normalize` only on mount: re-key when the rule flips.
                key={`norm-${normalize}`}
                series={chartSeries}
                height={320}
                allowTypeSwitch
                hidePresets
                normalize={normalize}
                source={sourceNames.join(" · ") || null}
                asOf={asOf}
                exportName={fileSlug("dexp", focusRef?.seriesId ?? "series", range)}
                bands={shadingBands}
                controls={chartControls}
                testId="dexp-chart"
                emptyText="No plottable values in this window"
                note={`Gaps are shown as breaks, never as zero. Source and as-of are in the footer. ${recessionNote(focusRecessions, recessionsOn)}`}
              />
            </div>

            {axisPlan.sharedUnits.length > 0 ? (
              <p className="dexp-hint" role="note">
                {`${axisPlan.sharedUnits.join(", ")} ${
                  axisPlan.sharedUnits.length > 1 ? "series share" : "series shares"
                } the right axis with ${axisPlan.rightUnit ?? "another unit"}; compare them on the index-100 base.`}
              </p>
            ) : null}

            <div className="dexp-table-wrap">
              <h3 className="dexp-table-title">
                Observations{focusRef ? ` · ${focusRef.label}` : ""}
                {focusUnit ? <span className="dexp-table-unit"> ({focusUnit})</span> : null}
              </h3>
              {tableRows.length === 0 ? (
                <p className="dexp-hint">No observations for this series in the window.</p>
              ) : (
                <div className="dexp-table-scroll">
                  <table className="dexp-table">
                    <caption className="dexp-sr">Observations, newest first</caption>
                    <thead>
                      <tr>
                        <th scope="col">Date</th>
                        <th scope="col" className="dexp-num">
                          Value
                        </th>
                        <th scope="col" className="dexp-num">
                          Change
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {tableRows.slice(0, TABLE_LIMIT).map((row) => (
                        <tr key={row.date}>
                          <td>{row.date}</td>
                          <td className="dexp-num">
                            {row.value == null ? formatMissing : formatCardValue(row.value)}
                          </td>
                          <td className="dexp-num">
                            {row.change == null
                              ? formatMissing
                              : formatSignedNumber(row.change, 4)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {tableRows.length > TABLE_LIMIT ? (
                    <p className="dexp-hint">
                      Showing the newest {TABLE_LIMIT} of {tableRows.length} observations.
                    </p>
                  ) : null}
                </div>
              )}
            </div>
          </>
        ) : null}
      </section>
    </div>
  );

  return (
    <Pane>
      <PaneHeader
        code={code}
        title="Data Explorer"
        subtitle={
          slots.length > 0
            ? `${okRefs.length} of ${slots.length} drawn · ${range === "MAX" ? "all history" : `last ${range}`}`
            : "Official macro series"
        }
      />
      <PaneBody>
        {slots.map((s) => (
          <SeriesLoader
            key={s.key}
            code={code}
            reference={s}
            range={range}
            recessionsOn={recessionChoice === "on"}
            onResult={onResult}
          />
        ))}
        {body}
      </PaneBody>
      <PaneFooter>
        <StatusSection label="sources" value={sourceNames.join(", ") || "—"} />
        <StatusDivider />
        <StatusSection label="as of" value={asOf ?? "—"} />
        <StatusDivider />
        <StatusSection
          label="cache"
          value={allCache ? "cached" : okRefs.length ? "live" : "—"}
        />
        {providersQ.state === "error" ? (
          <>
            <StatusDivider />
            <StatusSection label="sources list" value="unavailable" />
          </>
        ) : null}
      </PaneFooter>
    </Pane>
  );
}
