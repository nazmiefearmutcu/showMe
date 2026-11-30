import type { FeedRowsBlock } from "./news-sources";

function stamp(iso: string | null | undefined): string {
  if (!iso) return "time unknown";
  return `${iso.slice(0, 16).replace("T", " ")} UTC`;
}

/** Plain-language line for each state of the enabled-feed block. Nothing is hidden: every gap is named. */
export function feedRowsStateText(block: FeedRowsBlock): string {
  switch (block.status) {
    case "none_enabled":
      return "No feed is enabled. Turn one on in the Sources panel to list its items here.";
    case "empty": {
      const failing = block.sources.filter((s) => !s.ok);
      const named = failing.length
        ? ` ${failing.length} of ${block.sources.length} feed(s) did not answer: ${failing
            .map((s) => `${s.name} (${s.error ?? "no answer"})`)
            .join("; ")}.`
        : "";
      return `The enabled feeds returned no items right now.${named}`;
    }
    case "no_match":
      return block.note;
    case "timed_out":
      return "The enabled feeds are still loading; the next automatic refresh shows their items.";
    case "error":
      return block.note || "The enabled feeds could not be read.";
    case "disabled":
      return "The enabled feeds are not loaded on this view.";
    case "ok":
      return block.note;
  }
}

/**
 * Feed items from the user's enabled sources, shown beside the ranked stories. Rows are newest first and
 * carry their provenance (DEF or USR) and feed name; they have no quality, importance or sentiment because
 * none was computed for them.
 */
export function FeedRowsPanel({ block }: { block: FeedRowsBlock | null }) {
  if (!block) {
    return (
      <p className="aw-drawer__empty" role="status">
        The enabled feeds have not loaded yet.
      </p>
    );
  }
  return (
    <section className="aw-drawer" aria-label="Items from enabled sources">
      <h4 className="aw-drawer__h">
        Enabled sources <span className="aw-mono">as of {stamp(block.as_of)}</span>
      </h4>
      <p className="aw-drawer__empty" role="note">
        {feedRowsStateText(block)}
      </p>
      {block.rows.length > 0 ? (
        <ol className="aw-sources__items">
          {block.rows.map((item, idx) => (
            <li key={`${item.provenance.source_id}-${idx}`}>
              <span className="aw-chip aw-mono">{item.provenance.label}</span>{" "}
              {item.link && /^https?:\/\//i.test(item.link) ? (
                <a href={item.link} target="_blank" rel="noreferrer noopener">
                  {item.title}
                </a>
              ) : (
                <span>{item.title}</span>
              )}{" "}
              <span className="aw-mono">
                {item.provenance.source_name} · {stamp(item.published_at)}
              </span>
            </li>
          ))}
        </ol>
      ) : null}
    </section>
  );
}
