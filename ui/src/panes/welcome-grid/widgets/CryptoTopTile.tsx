/**
 * Crypto top list: the largest coins by market cap from the MAP crypto view
 * (keyless CoinGecko markets batch, reused without a new backend function).
 * Coverage is the provider's top-100 batch, and the tile says so.
 */
import { useEffect, useMemo } from "react";
import { ChangeText, Empty } from "@/design-system";
import { formatCompact } from "@/viz";
import { useFunction } from "@/lib/useFunction";
import { formatPrice } from "@/lib/format";
import { useHomeRefreshEpoch } from "../home-refresh";
import { TileFooter } from "./TileParts";
import { finiteOrNull, topByMarketCap } from "./widget-math";

const TOP_N = 10;
const MAP_PARAMS = { view: "crypto" } as const;

interface MapCryptoRow {
  symbol?: string;
  name?: string;
  last?: number | null;
  change_pct?: number | null;
  market_cap?: number | null;
  as_of?: string | null;
  source?: string;
}

interface MapPayload {
  status?: string;
  reason?: string;
  rows?: MapCryptoRow[];
  coverage_scope?: string;
}

export function CryptoTopTile() {
  const epoch = useHomeRefreshEpoch();
  const { state, data, error, refetch } = useFunction<MapPayload>({
    code: "MAP",
    params: MAP_PARAMS,
  });
  useEffect(() => {
    if (epoch === 0) return;
    refetch();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- epoch is the trigger
  }, [epoch]);

  const payload: MapPayload = data?.data ?? {};
  const rows = useMemo(() => {
    const clean = (payload.rows ?? [])
      .filter(
        (r): r is MapCryptoRow & { symbol: string } =>
          typeof r.symbol === "string" && r.symbol !== "",
      )
      .map((r) => ({
        symbol: r.symbol,
        name: r.name ?? r.symbol,
        last: finiteOrNull(r.last),
        changePct: finiteOrNull(r.change_pct),
        marketCap: finiteOrNull(r.market_cap),
      }));
    return topByMarketCap(clean, TOP_N);
  }, [payload.rows]);

  const source = data?.sources?.length
    ? data.sources.join(", ")
    : "CoinGecko markets (via MAP)";
  const asOf = typeof data?.metadata?.as_of === "string" ? data.metadata.as_of : null;
  // The provider's ranking is by market cap only when it supplies caps; the
  // Binance fallback has none, so the list is then in provider order and says so.
  const rankedByCap = rows.some((r) => r.marketCap != null);
  const rankNote =
    payload.coverage_scope ??
    (rankedByCap
      ? "Top 100 provider coins, ranked by market cap"
      : "Provider order: no market caps supplied, not ranked by cap");

  return (
    <div className="wgt" data-testid="widget-crypto-top">
      {state === "error" ? (
        <Empty
          title="Crypto list unavailable"
          body={error?.message ?? "The provider did not answer."}
        />
      ) : state === "loading" || state === "idle" ? (
        <p className="wgt__muted">Loading the crypto list</p>
      ) : rows.length === 0 ? (
        <Empty
          title="No crypto rows"
          body={payload.reason ?? "The provider returned no coins."}
        />
      ) : (
        <table className="wgt__table" data-testid="crypto-top-rows">
          <caption className="wgt__sr">Largest crypto assets by market cap</caption>
          <thead>
            <tr>
              <th scope="col">#</th>
              <th scope="col">Coin</th>
              <th scope="col" className="wgt__num">
                Price
              </th>
              <th scope="col" className="wgt__num">
                24h
              </th>
              <th scope="col" className="wgt__num">
                Mkt cap
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={r.symbol}>
                <td className="wgt__num">{i + 1}</td>
                <td>
                  <span className="wgt__sym">{r.symbol}</span>
                </td>
                <td className="wgt__num">{r.last == null ? "—" : formatPrice(r.last)}</td>
                <td className="wgt__num">
                  <ChangeText value={r.changePct} suffix="%" />
                </td>
                <td className="wgt__num">
                  {r.marketCap == null ? "—" : `$${formatCompact(r.marketCap)}`}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <TileFooter
        source={source}
        asOf={asOf ?? "provider timestamp missing"}
        note={rankNote}
      />
    </div>
  );
}
