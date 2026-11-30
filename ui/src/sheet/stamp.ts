/**
 * As-of stamp for a table sent to SHEET, read from a function response
 * envelope. Only the observation time counts (data.as_of, then as_of, then
 * asOf); the server's answer time is never used as a stamp. Returns undefined
 * when the envelope carries none, so the send is refused rather than stamped
 * with a guess.
 */
import { observationAsOf } from "@/lib/pane-contract-store";

export function envelopeAsOf(envelope: unknown): string | undefined {
  if (!envelope || typeof envelope !== "object") return undefined;
  const record = envelope as Record<string, unknown>;
  const inner = record.data;
  const data = inner && typeof inner === "object" ? (inner as Record<string, unknown>) : {};
  return observationAsOf(record, data);
}
