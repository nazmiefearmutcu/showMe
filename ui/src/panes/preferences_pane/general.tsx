/**
 * General preferences: what happens when the main window closes, the display
 * currency (amounts converted with ECB reference rates, or shown in USD when
 * the rates are missing or old), and the interface language. Every choice is
 * saved on this machine.
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import { Card, CardBody, CardHeader } from "@/design-system";
import { listLocales, setLocale, useLocale } from "@/i18n";
import {
  DISPLAY_CURRENCIES,
  describeFxStatus,
  getFxStatus,
  loadFxRates,
  readDisplayCurrency,
  subscribeFxStatus,
  writeDisplayCurrency,
} from "@/lib/display-currency";
import {
  CLOSE_BEHAVIOURS,
  readCloseBehaviour,
  writeCloseBehaviour,
  type CloseBehaviour,
} from "@/lib/window-close";
import { LOCALE_LABELS } from "./_types";

const CLOSE_LABELS: Record<CloseBehaviour, { title: string; hint: string }> = {
  quit: {
    title: "Quit showMe",
    hint: "Closing the main window ends the app.",
  },
  hide: {
    title: "Keep running in the tray",
    hint: "Closing the main window hides it. Click the tray icon to bring it back.",
  },
};

const CURRENCY_LABELS: Record<(typeof DISPLAY_CURRENCIES)[number], string> = {
  USD: "US dollar (USD)",
  EUR: "Euro (EUR)",
  GBP: "Pound sterling (GBP)",
  JPY: "Japanese yen (JPY)",
  CHF: "Swiss franc (CHF)",
  CAD: "Canadian dollar (CAD)",
  AUD: "Australian dollar (AUD)",
  CNY: "Chinese yuan (CNY)",
  TRY: "Turkish lira (TRY)",
};

export function GeneralSection() {
  const [closeMode, setCloseMode] = useState<CloseBehaviour>(() => readCloseBehaviour());
  const [closeNote, setCloseNote] = useState<string | null>(null);
  const [currency, setCurrency] = useState<string>(() => readDisplayCurrency());
  const fx = useSyncExternalStore(subscribeFxStatus, getFxStatus, getFxStatus);
  const language = useLocale();

  useEffect(() => {
    void loadFxRates();
  }, []);

  const chooseClose = async (next: CloseBehaviour) => {
    setCloseMode(next);
    const applied = await writeCloseBehaviour(next);
    setCloseNote(
      applied
        ? null
        : "Saved. The setting takes effect in the desktop app; this browser tab has no window to close.",
    );
  };

  const chooseCurrency = (code: string) => {
    setCurrency(writeDisplayCurrency(code));
  };

  return (
    <div className="prefs-general" data-testid="prefs-general">
      <Card>
        <CardHeader>When the main window closes</CardHeader>
        <CardBody>
          <div
            role="radiogroup"
            aria-label="When the main window closes"
            className="prefs-locale-grid"
          >
            {CLOSE_BEHAVIOURS.map((mode) => (
              <button
                type="button"
                key={mode}
                role="radio"
                aria-checked={mode === closeMode}
                onClick={() => void chooseClose(mode)}
                className={`prefs-locale-btn${mode === closeMode ? " prefs-locale-btn--active" : ""}`}
                title={CLOSE_LABELS[mode].hint}
              >
                {CLOSE_LABELS[mode].title}
              </button>
            ))}
          </div>
          <p style={{ fontSize: 12, color: "var(--text-mute)", margin: "8px 0 0" }}>
            {CLOSE_LABELS[closeMode].hint}
          </p>
          {closeNote ? (
            <p
              role="status"
              style={{ fontSize: 12, color: "var(--text-mute)", margin: "6px 0 0" }}
            >
              {closeNote}
            </p>
          ) : null}
        </CardBody>
      </Card>

      <Card>
        <CardHeader>Display currency</CardHeader>
        <CardBody>
          <label style={{ display: "grid", gap: 6, maxWidth: 360 }}>
            <span style={{ fontSize: 12, color: "var(--text-mute)" }}>Show amounts in</span>
            <select
              aria-label="Display currency"
              value={currency}
              onChange={(e) => chooseCurrency(e.target.value)}
              style={{ font: "inherit", padding: "4px 6px" }}
            >
              {DISPLAY_CURRENCIES.map((code) => (
                <option key={code} value={code}>
                  {CURRENCY_LABELS[code]}
                </option>
              ))}
            </select>
          </label>
          <p
            role="status"
            data-testid="fx-status"
            style={{ fontSize: 12, color: "var(--text-mute)", margin: "8px 0 0" }}
          >
            {describeFxStatus(fx, currency)}
          </p>
          <p style={{ fontSize: 11, color: "var(--text-mute)", margin: "4px 0 0" }}>
            Source: European Central Bank euro reference rates, published on working days.
            Converted amounts are estimates at that fixing, not live quotes.
          </p>
        </CardBody>
      </Card>

      <Card>
        <CardHeader>Interface language</CardHeader>
        <CardBody>
          <div
            role="radiogroup"
            aria-label="Interface language"
            className="prefs-locale-grid"
          >
            {listLocales().map((code) => (
              <button
                type="button"
                key={code}
                role="radio"
                aria-checked={code === language}
                onClick={() => setLocale(code)}
                className={`prefs-locale-btn${code === language ? " prefs-locale-btn--active" : ""}`}
              >
                {LOCALE_LABELS[code]}
              </button>
            ))}
          </div>
          <p style={{ fontSize: 12, color: "var(--text-mute)", margin: "8px 0 0" }}>
            Saved on this machine. The same choice is also under Appearance.
          </p>
        </CardBody>
      </Card>
    </div>
  );
}
