import { useEffect, useMemo, useState } from "react";
import {
  Card,
  CardBody,
  CardHeader,
  Pill,
  PresetThumb,
} from "@/design-system";
import {
  PRESET_LABELS,
  presetColors,
  type CustomColors,
  type Density,
  type Preset,
  type ThemeState,
} from "@/lib/theme";
import { listLocales, t, type Locale } from "@/i18n";
import { computeContrast, isLightHex } from "@/lib/a11y";
import {
  POPULAR_TIMEZONES,
  formatTime as formatTzTime,
  getSystemTimezone,
  listAllTimezones,
  readManualTimezone,
  setTimezoneMode,
  timezoneOffsetLabel,
  useTimezone,
  useTimezoneMode,
  writeTimezone,
} from "@/lib/timezone";
import { toast } from "@/lib/toast";
import { useShowWorldClocks, writeShowWorldClocks } from "@/lib/statusbar-prefs";
import { APPEARANCE_PRESETS, LOCALE_LABELS } from "./_types";

/** Shows or hides the NY / LON / TOK clocks in the Statusbar. Applies at once. */
function WorldClocksToggle() {
  const show = useShowWorldClocks();
  return (
    <label style={{ display: "flex", gap: 8, alignItems: "center" }}>
      <input
        type="checkbox"
        checked={show}
        onChange={(e) => writeShowWorldClocks(e.target.checked)}
      />
      <span>Show exchange clocks (NY, LON, TOK) in the status bar</span>
    </label>
  );
}

export function AppearanceSection({
  state,
  density,
  locale: loc,
  onPreset,
  onCustom,
  onDensity,
  onLocale,
}: {
  state: ThemeState;
  density: Density;
  locale: Locale;
  onPreset: (p: Preset) => void;
  onCustom: (slot: keyof CustomColors, hex: string) => void;
  onDensity: (d: Density) => void;
  onLocale: (l: Locale) => void;
}) {
  const colors = state.preset === "custom" ? state.custom : presetColors(state.preset);

  return (
    <div className="u-flex u-flex-col u-gap-12">
      <Card>
        <CardHeader
          trailing={
            <Pill tone="accent" variant="soft" withDot={false}>
              {PRESET_LABELS[state.preset]}
            </Pill>
          }
        >
          {t("preferences.appearance.theme_presets")}
        </CardHeader>
        <CardBody>
          <div className="prefs-preset-grid">
            {APPEARANCE_PRESETS.map((p) => {
              const c = presetColors(p);
              return (
                <PresetThumb
                  key={p}
                  bg={c.bg}
                  surface={c.surface}
                  accent={c.accent}
                  active={state.preset === p}
                  label={PRESET_LABELS[p]}
                  caption={`${c.bg.toUpperCase()} · ${c.accent.toUpperCase()}`}
                  onClick={() => onPreset(p)}
                />
              );
            })}
            <PresetThumb
              bg={state.preset === "custom" ? state.custom.bg : "var(--bg)"}
              surface={state.preset === "custom" ? state.custom.surface : "var(--surface)"}
              accent={state.preset === "custom" ? state.custom.accent : "var(--accent)"}
              active={state.preset === "custom"}
              label={t("preferences.appearance.custom_label")}
              caption={t("preferences.appearance.custom_caption")}
              onClick={() => onPreset("custom")}
            />
          </div>
        </CardBody>
      </Card>

      <Card>
        <CardHeader
          trailing={
            <button
              type="button"
              onClick={() =>
                // Reset to the current non-custom preset (the "home" preset is
                // papyrus), NOT always midnight — resetting from papyrus used to
                // jump the whole app to a dark theme.
                onPreset(state.preset === "custom" ? "papyrus" : state.preset)
              }
              className="btn btn--ghost prefs-reset-btn"
              title={t("preferences.appearance.reset_to_default")}
            >
              {t("preferences.appearance.reset_to_default")}
            </button>
          }
        >
          {t("preferences.appearance.custom_colors")}
        </CardHeader>
        <CardBody>
          <p className="prefs-lede">{t("preferences.appearance.lede")}</p>
          <div className="prefs-color-grid">
            <ColorSlot
              label={t("preferences.appearance.background")}
              hex={colors.bg}
              onChange={(v) => onCustom("bg", v)}
            />
            <ColorSlot
              label={t("preferences.appearance.surface")}
              hex={colors.surface}
              onChange={(v) => onCustom("surface", v)}
            />
            <ColorSlot
              label={t("preferences.appearance.accent")}
              hex={colors.accent}
              onChange={(v) => onCustom("accent", v)}
            />
          </div>
          <ColorPreviewStrip
            bg={colors.bg}
            surface={colors.surface}
            accent={colors.accent}
          />
          <ContrastWarning bg={colors.bg} surface={colors.surface} accent={colors.accent} />
        </CardBody>
      </Card>

      <Card>
        <CardHeader
          trailing={
            <Pill tone="accent" variant="soft" withDot={false}>
              <TimezoneClock />
            </Pill>
          }
        >
          {t("preferences.appearance.timezone")}
        </CardHeader>
        <CardBody>
          <TimezonePicker />
        </CardBody>
      </Card>

      <Card>
        <CardHeader>Status bar</CardHeader>
        <CardBody>
          <WorldClocksToggle />
        </CardBody>
      </Card>

      <Card>
        <CardHeader>{t("preferences.appearance.density")}</CardHeader>
        <CardBody>
          <div
            role="radiogroup"
            aria-label={t("preferences.appearance.density")}
            className="u-flex u-gap-6"
          >
            {(["compact", "comfortable"] as Density[]).map((d) => (
              <button
                type="button"
                key={d}
                role="radio"
                aria-checked={d === density}
                onClick={() => onDensity(d)}
                className={`prefs-density-btn${d === density ? " prefs-density-btn--active" : ""}`}
              >
                <span>{t(`preferences.appearance.density_${d}`)}</span>
                <span
                  aria-hidden
                  className={`prefs-density-stripe prefs-density-stripe--${d}`}
                />
              </button>
            ))}
          </div>
        </CardBody>
      </Card>

      <Card>
        <CardHeader>{t("preferences.appearance.language")}</CardHeader>
        <CardBody>
          <div
            role="radiogroup"
            aria-label={t("preferences.appearance.language")}
            className="prefs-locale-grid"
          >
            {listLocales().map((l) => (
              <button
                type="button"
                key={l}
                role="radio"
                aria-checked={l === loc}
                onClick={() => onLocale(l)}
                className={`prefs-locale-btn${l === loc ? " prefs-locale-btn--active" : ""}`}
              >
                {LOCALE_LABELS[l]}
              </button>
            ))}
          </div>
        </CardBody>
      </Card>
    </div>
  );
}

function ColorSlot({
  label,
  hex,
  onChange,
}: {
  label: string;
  hex: string;
  onChange: (v: string) => void;
}) {
  const [draft, setDraft] = useState(hex);
  const [invalid, setInvalid] = useState(false);
  useEffect(() => {
    setDraft(hex);
    setInvalid(false);
  }, [hex]);
  const isValidHex = (v: string) => /^#([0-9a-f]{3}){1,2}$/i.test(v);
  const commit = (v: string) => {
    if (isValidHex(v)) {
      setInvalid(false);
      onChange(v);
    } else {
      // Surface feedback then restore the last valid value so the swatch and
      // text never drift out of sync from a typo.
      setInvalid(true);
      setDraft(hex);
    }
  };
  return (
    <div className="prefs-color-slot">
      <span className="prefs-color-slot__label">{label}</span>
      <div className="prefs-color-slot__inner">
        <label
          className="prefs-color-slot__swatch"
          style={{ background: hex }}
        >
          <input
            type="color"
            value={hex}
            onChange={(e) => {
              setDraft(e.target.value);
              commit(e.target.value);
            }}
            className="prefs-color-slot__input"
          />
        </label>
        <input
          type="text"
          value={draft}
          aria-invalid={invalid || undefined}
          onChange={(e) => {
            setDraft(e.target.value);
            if (invalid) setInvalid(false);
          }}
          onBlur={() => commit(draft)}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit(draft);
          }}
          spellCheck={false}
          className="prefs-color-slot__hex"
        />
        <button
          type="button"
          onClick={() => navigator.clipboard?.writeText(hex)}
          title="Copy hex"
          aria-label="Copy hex color"
          className="prefs-color-slot__copy"
        >
          ⎘
        </button>
      </div>
      {invalid && (
        <span role="alert" className="prefs-color-slot__error">
          {t(
            "preferences.appearance.invalid_hex",
            "Enter a valid hex color, e.g. #1a2b3c",
          )}
        </span>
      )}
    </div>
  );
}

function ColorPreviewStrip({
  bg,
  surface,
  accent,
}: {
  bg: string;
  surface: string;
  accent: string;
}) {
  // Flip overlay text base depending on surface luminance so the mock-row
  // text and mute KPI labels survive Papyrus / custom-light pickers.
  const textBase = isLightHex(surface) ? "26, 22, 18" : "255, 255, 255";
  const rootStyle: React.CSSProperties = {
    ["--mock-bg" as string]: bg,
    ["--mock-surface" as string]: surface,
    ["--mock-accent" as string]: accent,
    ["--mock-text-base" as string]: textBase,
  };
  // Preview-only mock; never reaches production.
  // Neutral, clearly-fake numbers so this strip never leaks real-looking
  // figures into Preferences screenshots, the way the prior DOGEUSDT
  // $86,617 / $590,397 placeholders did. The labels intentionally read
  // "Example asset" so demo state cannot be mistaken for portfolio truth.
  return (
    <div className="prefs-mock" style={rootStyle} data-preview="mock">
      <div className="prefs-mock__row">
        <MockKpi label={t("fn.welcome.market_value")} value="$10,000" tone="neutral" />
        <MockKpi label={t("fn.welcome.pnl")} value="+$100" tone="positive" />
        <MockKpi label={t("fn.welcome.positions")} value="2" tone="neutral" />
      </div>
      <div className="prefs-mock__table">
        <span className="prefs-mock__cell">EXAMPLE ASSET-1</span>
        <span className="prefs-mock__cell prefs-mock__cell--mute">$1,000</span>
        <span className="prefs-mock__cell prefs-mock__cell--negative">-$10</span>
        <span className="prefs-mock__cell prefs-mock__cell--accent">5.0%</span>
      </div>
      <div className="prefs-mock__table">
        <span className="prefs-mock__cell">EXAMPLE ASSET-2</span>
        <span className="prefs-mock__cell prefs-mock__cell--mute">$2,500</span>
        <span className="prefs-mock__cell prefs-mock__cell--accent">+$50</span>
        <span className="prefs-mock__cell prefs-mock__cell--accent">2.0%</span>
      </div>
    </div>
  );
}

function MockKpi({
  label,
  value,
  tone,
}: {
  label: string;
  value: string;
  tone: "positive" | "negative" | "neutral";
}) {
  return (
    <div className="prefs-mock-kpi">
      <span className="prefs-mock-kpi__label">{label}</span>
      <span className={`prefs-mock-kpi__value prefs-mock-kpi__value--${tone}`}>{value}</span>
      <span className="prefs-mock-kpi__rail" />
    </div>
  );
}

/**
 * UI-INT-03 P1: surface a live WCAG contrast warning when the user's custom
 * palette either collapses two surfaces to the same color or drops below
 * AA-large (3:1) for accent-on-bg / surface text. Inline so users see the
 * problem before they switch presets and lose the diagnostic.
 */
function ContrastWarning({
  bg,
  surface,
  accent,
}: {
  bg: string;
  surface: string;
  accent: string;
}) {
  const issues: string[] = [];
  const bgVsSurface = computeContrast(bg, surface);
  if (bgVsSurface != null && bgVsSurface < 1.05) {
    issues.push(t("preferences.appearance.surface_equals_bg"));
  }
  // Pick the foreground that the active surface would actually display:
  // dark text on light bg (papyrus), light text on dark bg (midnight et al).
  const expectedText = isLightHex(bg) ? "#1a1612" : "#eceef2";
  const textBg = computeContrast(expectedText, bg);
  if (textBg != null && textBg < 4.5) {
    issues.push(`Text on background: ${textBg.toFixed(1)}:1 (AA fail).`);
  }
  const accentOnSurface = computeContrast(accent, surface);
  if (accentOnSurface != null && accentOnSurface < 3) {
    issues.push(`Accent on surface: ${accentOnSurface.toFixed(1)}:1 (focus ring may vanish).`);
  }
  if (!issues.length) return null;
  return (
    <div role="alert" className="prefs-contrast-warn">
      <strong className="prefs-contrast-warn__title">
        {t("preferences.appearance.contrast_warning")}
      </strong>
      <ul className="prefs-contrast-warn__list">
        {issues.map((msg) => (
          <li key={msg}>{msg}</li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Live wall-clock chip rendered next to the Timezone card header so users
 * can compare picks against "what is it actually now in that city" without
 * leaving the preferences pane.
 */
function TimezoneClock() {
  const tz = useTimezone();
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(id);
  }, []);
  return (
    <>
      {formatTzTime(now, { tz, seconds: true })} · {timezoneOffsetLabel(tz, now)}
    </>
  );
}

function TimezonePicker() {
  // Subscribed for the re-render, not the value: picking a new manual zone
  // must repaint this picker so `manualSelection` below re-reads the store.
  useTimezone();
  const mode = useTimezoneMode();
  const all = useMemo(() => listAllTimezones(), []);
  const systemTz = useMemo(() => getSystemTimezone(), []);
  // Plain read rather than a memo keyed on [mode, tz]: this returns a string
  // out of persisted state, so re-reading per render is both cheap and immune
  // to going stale on a signal we forgot to list. `useTimezone`/
  // `useTimezoneMode` already re-render this picker when either changes.
  const manualSelection = readManualTimezone();
  const onPick = (next: string) => {
    const applied = writeTimezone(next);
    toast.info(`Timezone → ${applied}`);
  };
  const onModeChange = (next: "auto" | "manual") => {
    setTimezoneMode(next);
    toast.info(
      next === "auto"
        ? `${t("preferences.appearance.timezone.auto")} → ${getSystemTimezone()}`
        : `${t("preferences.appearance.timezone.manual")} → ${readManualTimezone()}`,
    );
  };
  return (
    <div className="prefs-tz">
      <p className="prefs-lede">{t("preferences.appearance.timezone.hint")}</p>
      <div className="prefs-tz__row">
        <span className="prefs-tz__row-label" id="prefs-tz-mode-label">
          {t("preferences.appearance.timezone.mode")}
        </span>
        <div
          role="radiogroup"
          aria-labelledby="prefs-tz-mode-label"
          className="prefs-tz__chips"
        >
          <button
            type="button"
            role="radio"
            aria-checked={mode === "auto"}
            onClick={() => onModeChange("auto")}
            className={`prefs-tz__chip${mode === "auto" ? " prefs-tz__chip--active" : ""}`}
            title={systemTz}
          >
            {t("preferences.appearance.timezone.auto")} · {systemTz}
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={mode === "manual"}
            onClick={() => onModeChange("manual")}
            className={`prefs-tz__chip${mode === "manual" ? " prefs-tz__chip--active" : ""}`}
          >
            {t("preferences.appearance.timezone.manual")}
          </button>
        </div>
      </div>
      {mode === "manual" && (
        <>
          <div className="prefs-tz__row">
            <span className="prefs-tz__row-label">
              {t("preferences.appearance.timezone.popular")}
            </span>
            <div className="prefs-tz__chips">
              {POPULAR_TIMEZONES.slice(0, 6).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => onPick(opt.id)}
                  className={`prefs-tz__chip${
                    opt.id === manualSelection ? " prefs-tz__chip--active" : ""
                  }`}
                  title={opt.id}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
          <div className="prefs-tz__row">
            <label className="prefs-tz__row-label" htmlFor="prefs-tz-select">
              {t("preferences.appearance.timezone.other")}
            </label>
            <select
              id="prefs-tz-select"
              className="prefs-tz__select"
              value={manualSelection}
              onChange={(e) => onPick(e.target.value)}
            >
              {all.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
          </div>
        </>
      )}
    </div>
  );
}
