/**
 * POLY open-orders blotter — prediction-market order management section.
 *
 * Polymarket open orders, cancel and amend all sit behind the SIGNED account
 * (CLOB user endpoints with L2 API credentials). showMe has no prediction-market
 * account feature yet, and the keyless Gamma feed that drives the market list
 * above cannot show or change orders. So this blotter does not fetch anything:
 * it states the not-connected condition explicitly and offers no order
 * controls. Nothing here is a placeholder order list.
 */
import type { CSSProperties } from "react";
import { Empty, Pill, StatusDivider, StatusSection } from "@/design-system";

export function POLYBlotter() {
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
        <Pill tone="warn" variant="soft" withDot={false}>
          not connected
        </Pill>
      </header>
      <Empty
        title="Polymarket account not connected"
        body="Open orders for prediction markets are only available from a signed Polymarket account (CLOB user endpoint with L2 API authentication). showMe does not have an account connection for this yet, so no orders are listed and orders cannot be cancelled or amended here. The market odds above come from the keyless public feed and are unaffected."
        icon="○"
      />
      <footer style={footerStyle}>
        <StatusSection label="source" value="Polymarket CLOB (signed account)" />
        <StatusDivider />
        <StatusSection label="as of" value="—" />
        <StatusDivider />
        <StatusSection label="state" value="not connected" tone="warn" />
      </footer>
    </section>
  );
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
