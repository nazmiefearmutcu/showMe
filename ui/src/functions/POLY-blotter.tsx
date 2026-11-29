/**
 * POLY open-orders blotter — prediction-market order section.
 *
 * Polymarket open orders, cancel and amend sit behind the SIGNED account
 * (CLOB user endpoint with L2 API credentials). The backend reports that state
 * on the POLY payload as `account` (engine/data_sources/alt/polymarket_account.py):
 * only whether the three CLOB credentials are set, never their values. It never
 * sends an order list, so `open_orders` is always a gap here and this blotter
 * renders no order rows and no cancel, amend or cancel-all controls.
 *
 * States: loading, account not reported by this response, not connected
 * (names the missing credentials), and credentials set but orders not listed.
 */
import type { CSSProperties, ReactNode } from "react";
import { Empty, Pill, Skeleton, StatusDivider, StatusSection } from "@/design-system";

/** `account` block from the POLY payload (backend polymarket_account.account_state). */
export interface PolyAccountState {
  status?: string;
  connected?: boolean;
  credentials_present?: string[];
  missing?: string[];
  open_orders?: unknown;
  source?: string;
  as_of?: string;
  reason?: string;
}

export interface POLYBlotterProps {
  account?: PolyAccountState | null;
  loading?: boolean;
}

const SOURCE_LABEL = "Polymarket CLOB (signed account)";

export function POLYBlotter({ account, loading = false }: POLYBlotterProps) {
  const asOf = formatAsOf(account?.as_of);

  let pillLabel = "unknown";
  let pillTone: "neutral" | "warn" = "neutral";
  let body: ReactNode = null;

  if (loading && !account) {
    body = <Skeleton height={56} />;
  } else if (!account) {
    pillLabel = "not reported";
    body = (
      <Empty
        title="Account state not reported"
        body="This response did not include the signed-account state, so open orders are not shown. The market odds above are unaffected."
        icon="○"
      />
    );
  } else if (account.status === "not_connected") {
    pillLabel = "not connected";
    pillTone = "warn";
    body = (
      <Empty
        title="Polymarket account not connected"
        body={
          <span>
            {account.reason ??
              "Open orders need a signed Polymarket account (CLOB user endpoint with L2 API credentials)."}
            {account.missing && account.missing.length > 0 ? (
              <>
                {" Missing: "}
                {account.missing.map((name, i) => (
                  <span key={name}>
                    {i > 0 ? ", " : ""}
                    <code>{name}</code>
                  </span>
                ))}
                .
              </>
            ) : null}
          </span>
        }
        icon="○"
      />
    );
  } else if (account.status === "signed_listing_unavailable") {
    pillLabel = "credentials set";
    pillTone = "warn";
    body = (
      <Empty
        title="Open orders not listed"
        body={
          account.reason ??
          "Polymarket API credentials are set, but showMe does not list signed orders yet."
        }
        icon="○"
      />
    );
  } else {
    pillLabel = "unavailable";
    pillTone = "warn";
    body = (
      <Empty
        title="Account state unavailable"
        body="The signed-account state could not be read, so open orders are not shown."
        icon="!"
      />
    );
  }

  return (
    <section
      aria-labelledby="poly-blotter-title"
      data-testid="poly-blotter"
      style={blotterStyle}
    >
      <header style={headerStyle}>
        <h3 id="poly-blotter-title" style={titleStyle}>
          Open orders
        </h3>
        <Pill tone={pillTone} variant="soft" withDot={false}>
          {pillLabel}
        </Pill>
      </header>
      {body}
      <footer style={footerStyle}>
        <StatusSection label="source" value={SOURCE_LABEL} />
        <StatusDivider />
        <StatusSection label="as of" value={asOf} />
        <StatusDivider />
        <StatusSection label="orders" value="not available" tone="warn" />
      </footer>
    </section>
  );
}

/** Render an ISO timestamp as a short UTC stamp; a missing or invalid value is a gap. */
export function formatAsOf(iso: string | undefined | null): string {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return "—";
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

const blotterStyle: CSSProperties = {
  border: "1px solid var(--border-card)",
  borderRadius: "var(--radius-md)",
  background: "var(--surface-2)",
  padding: 12,
  display: "grid",
  gap: 8,
};

const headerStyle: CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 8,
};

const titleStyle: CSSProperties = {
  margin: 0,
  fontSize: "var(--font-size-md)",
  fontWeight: 600,
  color: "var(--text-display)",
};

const footerStyle: CSSProperties = {
  display: "flex",
  flexWrap: "wrap",
  alignItems: "center",
  gap: 6,
};
