/**
 * Shared formatting helpers for the Awareness calendar panes (ECO, MEET economic rows,
 * ERN, IPO, EE, EVTS, CACT). Pure functions only: they render what the payload carries
 * and never invent a value.
 */

/** Provider names from a `sources` list (objects with `provider`, or plain strings). */
export function providerNames(sources: unknown): string[] {
  if (!Array.isArray(sources)) return [];
  const out: string[] = [];
  for (const s of sources) {
    let name: string | null = null;
    if (typeof s === "string") name = s;
    else if (s && typeof s === "object" && typeof (s as { provider?: unknown }).provider === "string") {
      name = (s as { provider: string }).provider;
    }
    const trimmed = name?.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

/** Only http(s) URLs may become links. */
export function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  return /^https?:\/\//i.test(value.trim());
}

/** "kalshi" -> "Kalshi". Leaves an already-capitalised or empty name alone. */
export function capitalise(name: string): string {
  if (!name) return name;
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** A number at most 2 decimals, locale-grouped. Non-finite input returns the missing sentinel. */
export function formatMaxTwo(value: number | null | undefined, missing = "—"): string {
  if (typeof value !== "number" || !Number.isFinite(value)) return missing;
  return value.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

/** "2026-11-29T01:50:00+00:00" -> "2026-11-29 01:50 UTC". Unparseable input is returned as given. */
export function formatUtcStamp(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const t = Date.parse(String(iso));
  if (Number.isNaN(t)) return String(iso);
  const d = new Date(t);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC`;
}

/**
 * Words for the payload's time_of_day. Absent, null or blank values return null (callers render
 * nothing). The payload's explicit not-supplied markers ("unknown", "time-not-supplied") read
 * "time not set". Any other non-empty value renders as the raw value, never as a guess.
 */
export function timeLabel(time: string | null | undefined): string | null {
  if (typeof time !== "string") return null;
  const value = time.trim();
  if (!value) return null;
  switch (value) {
    case "bmo":
      return "before open";
    case "amc":
      return "after close";
    case "dmh":
      return "market hours";
    case "unknown":
    case "time-not-supplied":
      return "time not set";
    default:
      return value;
  }
}

/** Label for the payload's date_status; a conflict carries each provider's date in its title. */
export function dateStatusOf(
  status: string | null | undefined,
  dateSources: Record<string, string> | null | undefined,
): { label: string; tone: "released" | "awaiting" | "unavailable" | "conflict" | "other"; title?: string } | null {
  if (!status) return null;
  const sourcesText = dateSources
    ? Object.entries(dateSources)
        .map(([provider, date]) => `${provider}: ${date}`)
        .join(" · ")
    : "";
  switch (status) {
    case "reported":
      return { label: "reported", tone: "released" };
    case "confirmed":
      return { label: "confirmed", tone: "released" };
    case "unconfirmed":
      return { label: "unconfirmed", tone: "awaiting" };
    case "conflict":
      return { label: "dates conflict", tone: "conflict", title: sourcesText || undefined };
    case "deadline":
      return { label: "KAP deadline", tone: "unavailable" };
    case "unstated":
      return { label: "date not confirmed", tone: "unavailable" };
    default:
      return { label: status.replace(/_/g, " "), tone: "other" };
  }
}

