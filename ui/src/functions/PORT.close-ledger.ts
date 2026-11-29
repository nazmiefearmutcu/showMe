/**
 * Plain-language ledger status for a paper close (PORT close panel). Pure, no network.
 *
 * The status comes from POST /api/portfolio/positions/{symbol}/close. A missing status
 * (an older server) shows nothing rather than guessing that the sale was booked.
 */
import { formatNumber } from "@/lib/format";

/** What the tax-lot ledger did (or would do) with the sale. */
export interface CloseLedger {
  status: "ready" | "needs_import" | "blocked" | "booked";
  reason?: string;
  import_quantity?: number;
  imported_quantity?: number;
  sale_rows?: number[];
}

export function describeCloseLedger(ledger: CloseLedger | null | undefined): string | null {
  if (!ledger) return null;
  switch (ledger.status) {
    case "ready":
      return "Ledger: this sale will be booked in the local tax-lot ledger.";
    case "needs_import":
      return `Ledger: ${formatNumber(ledger.import_quantity ?? null, 6)} units of the paper position are not in the ledger yet. They are imported at average cost, then the sale is booked.`;
    case "blocked":
      return `Ledger: the sale would not be booked. ${ledger.reason ?? ""}`.trim();
    case "booked":
      return `Booked in the local tax-lot ledger${ledger.imported_quantity ? ` (imported ${formatNumber(ledger.imported_quantity, 6)} units first)` : ""}.`;
    default:
      return null;
  }
}
