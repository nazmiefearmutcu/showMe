/**
 * PreferencesChrome — native tab navigation for the Preferences pane.
 *
 * Extracted in 2026-05-24 to remove the production-path dependency on
 * `@/design-export/showme-design-export`. The previous implementation
 * used `SettingsDesignExportRenderer chromeOnly` purely for the tab
 * strip; this component renders the same affordance with native UI.
 */
import type { SectionId } from "./_types";
import { SECTIONS } from "./_types";
import "./navigation.css";

const SECTION_LABELS: Record<SectionId, string> = {
  general: "General",
  appearance: "Appearance",
  data: "Data",
  streams: "Streams",
  voice: "Voice",
  secrets: "Secrets",
  migration: "Migration",
  llm: "LLM",
  mcp: "MCP servers",
  keys: "Keys",
  logging: "Logging",
  storage: "Storage",
  about: "About",
};

export function PreferencesChrome({
  section,
  onSection,
}: {
  section: SectionId;
  onSection: (next: SectionId) => void;
}) {
  return (
    <aside className="prefs-navigation">
    <h2>Settings</h2>
    <nav
      role="tablist"
      aria-label="Preferences sections"
      aria-orientation="vertical"
      data-testid="preferences-chrome"
    >
      {SECTIONS.map((id) => (
        <button
          key={id}
          role="tab"
          aria-selected={section === id}
          id={`prefs-tab-${id}`}
          aria-controls={`prefs-panel-${id}`}
          tabIndex={section === id ? 0 : -1}
          data-section={id}
          onClick={() => onSection(id)}
          onKeyDown={(event) => {
            const current = SECTIONS.indexOf(id);
            const next = event.key === "ArrowDown" ? (current + 1) % SECTIONS.length
              : event.key === "ArrowUp" ? (current + SECTIONS.length - 1) % SECTIONS.length
                : event.key === "Home" ? 0 : event.key === "End" ? SECTIONS.length - 1 : -1;
            if (next < 0) return;
            event.preventDefault();
            onSection(SECTIONS[next]);
            event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(`[data-section="${SECTIONS[next]}"]`)?.focus();
          }}
        >
          {SECTION_LABELS[id]}
        </button>
      ))}
    </nav>
    </aside>
  );
}
