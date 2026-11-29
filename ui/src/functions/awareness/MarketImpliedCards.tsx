import "@/styles/awareness-cal.css";
import { capitalise, formatMaxTwo, formatUtcStamp, isHttpUrl } from "./cal-format";

/**
 * Market-implied cards: one per economic row whose `market_implied` is set
 * (Awareness, from a prediction-market contract). The median is the headline value,
 * the mean is `expected`, and the provider links to its page only for http(s) URLs.
 * No contract volumes are shown: the payload does not carry them.
 */

export interface MarketImplied {
  provider?: string | null;
  series?: string | null;
  event_ticker?: string | null;
  median?: number | null;
  expected?: number | null;
  unit?: string | null;
  close_time?: string | null;
  url?: string | null;
  as_of?: string | null;
}

export interface MarketImpliedItem {
  id: string;
  title: string;
  country?: string | null;
  /** Release time already formatted in the pane's time zone. */
  whenText: string;
  implied: MarketImplied;
}

export function MarketImpliedCards({ items }: { items: MarketImpliedItem[] }) {
  if (items.length === 0) return null;
  return (
    <section className="aw-implied" aria-label="Market-implied values">
      <h3 className="aw-implied__heading">Market-implied</h3>
      <ul className="aw-implied__list">
        {items.map((item) => (
          <MarketImpliedCard key={item.id} item={item} />
        ))}
      </ul>
    </section>
  );
}

function MarketImpliedCard({ item }: { item: MarketImpliedItem }) {
  const { implied } = item;
  const unit = implied.unit ?? "";
  // No provider in the payload means no attribution at all; the literal word is never shown.
  const providerText = typeof implied.provider === "string" ? implied.provider.trim() : "";
  const providerName = providerText ? capitalise(providerText) : null;
  const linked = isHttpUrl(implied.url);
  const asOf = formatUtcStamp(implied.as_of);
  return (
    <li className="aw-implied__card" data-testid="market-implied-card">
      <div className="aw-implied__head">
        <span className="aw-implied__title">{item.title}</span>
        {item.country ? <span className="aw-implied__ctry">{item.country}</span> : null}
      </div>
      <div className="aw-implied__value terminal-grid-numeric">
        <span className="aw-implied__median">{formatMaxTwo(implied.median)}</span>
        {implied.median != null && unit ? <span className="aw-implied__unit">{unit}</span> : null}
      </div>
      <div className="aw-implied__expected">
        mean {formatMaxTwo(implied.expected)}
        {implied.expected != null && unit ? unit : ""}
      </div>
      <div className="aw-implied__when">Release {item.whenText}</div>
      <div className="aw-implied__src">
        {linked ? (
          <a href={implied.url!.trim()} target="_blank" rel="noopener noreferrer">
            {providerName ?? "Source page"}
          </a>
        ) : providerName ? (
          <span>{providerName}</span>
        ) : null}
        {asOf ? <span className="aw-implied__asof">{linked || providerName ? " · " : ""}as of {asOf}</span> : null}
      </div>
    </li>
  );
}
