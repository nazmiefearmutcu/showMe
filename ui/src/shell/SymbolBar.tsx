import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  listRecentSymbols,
  normalizeSymbolInput,
  pushRecentSymbol,
  removeRecentSymbol,
} from "@/lib/symbols";
import {
  resolveSymbolDetailed,
  searchSymbols,
  type SymbolMatch,
} from "@/lib/symbol-resolver";
import { symbolSuggestions } from "@/lib/symbol-suggest";
import { parseAssetTypeScope } from "@/lib/asset-type-search";
import { navigate } from "@/lib/router";
import { pushCommandHistory } from "@/lib/command-history";
import { Pill } from "@/design-system";

interface SymbolBarProps {
  code: string;
  symbol?: string;
}

/** Wait this long after the last keystroke before asking the directory. */
const SEARCH_DEBOUNCE_MS = 160;
const MAX_OPTIONS = 10;

/** "No listing" advice for the last submit (the bar stays where it is). */
interface Notice {
  typed: string;
  symbol: string;
  suggestions: SymbolMatch[];
}

export function SymbolBar({ code, symbol }: SymbolBarProps) {
  const [draft, setDraft] = useState(
    () => normalizeSymbolInput(symbol) || listRecentSymbols()[0] || "AAPL",
  );
  const [recent, setRecent] = useState<string[]>(() => listRecentSymbols());
  const [remote, setRemote] = useState<SymbolMatch[]>([]);
  /* The scope and text the directory answer belongs to. A scoped draft must
     never open or list rows that were fetched for an earlier draft. */
  const [remoteKey, setRemoteKey] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [notice, setNotice] = useState<Notice | null>(null);
  const searchSeq = useRef(0);
  const listId = `symbol-bar-options-${code}`;

  /* "/crypto btc" scopes the type-ahead to one asset type; the prefix is not
     a symbol, so the scope's term alone drives the search. */
  const scope = useMemo(() => parseAssetTypeScope(draft), [draft]);
  const scopeClass = scope?.assetClass;
  const query = scope ? scope.term : draft.trim();
  const isIdle = !query || query.toUpperCase() === normalizeSymbolInput(symbol);
  const requestKey = `${scopeClass ?? ""}|${query}`;
  const remoteFresh = remoteKey === requestKey;

  /* Options follow the draft. Listed companies and coins found by the
     directory (ticker or company name) lead; symbols the app already knows
     (recents, the static catalog) fill the rest. An idle box — empty, or
     still showing the pane's symbol — offers recents and the default list. */
  const options = useMemo<SymbolMatch[]>(() => {
    // A scoped draft offers only that asset type's directory matches.
    if (scopeClass) return remoteFresh ? remote.slice(0, MAX_OPTIONS) : [];
    const local = symbolSuggestions(draft, symbol, recent).map((s) => ({ symbol: s }));
    if (isIdle) return local.slice(0, MAX_OPTIONS);
    const seen = new Set<string>();
    const out: SymbolMatch[] = [];
    for (const item of [...remote, ...local]) {
      if (seen.has(item.symbol)) continue;
      seen.add(item.symbol);
      out.push(item);
    }
    return out.slice(0, MAX_OPTIONS);
  }, [draft, symbol, recent, remote, remoteFresh, isIdle, scopeClass]);

  useEffect(() => {
    const normalized = normalizeSymbolInput(symbol);
    if (normalized) {
      setDraft(normalized);
      return;
    }
    setDraft((current) => current || listRecentSymbols()[0] || "AAPL");
  }, [symbol]);
  useEffect(() => {
    if (symbol) pushRecentSymbol(symbol);
    setRecent(listRecentSymbols());
    setNotice(null);
  }, [symbol]);

  /* Debounced directory search; a slower answer for older text is dropped. */
  useEffect(() => {
    const seq = ++searchSeq.current;
    const key = `${scopeClass ?? ""}|${query}`;
    if (isIdle) {
      setRemote([]);
      setRemoteKey(key);
      return;
    }
    const timer = window.setTimeout(() => {
      void searchSymbols(query, 8, undefined, scopeClass).then((rows) => {
        if (seq === searchSeq.current) {
          setRemote(rows);
          setRemoteKey(key);
        }
      });
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [query, isIdle, scopeClass]);

  useEffect(() => {
    setActive(-1);
  }, [draft]);

  const go = (next: string) => {
    pushRecentSymbol(next);
    // L2 consistency: a GO here is the same command the titlebar command
    // line records — keep both inputs feeding one session history.
    pushCommandHistory(`${next} ${code}`);
    navigate(`/symbol/${next}/${code}`);
    setRecent(listRecentSymbols());
    setNotice(null);
    setOpen(false);
  };

  /**
   * Open what was typed. A ticker or company name with no US listing is
   * not opened silently: the bar says so and offers the nearest companies
   * (and "open anyway" — the directory covers US listings only).
   */
  const submit = async (typed: string) => {
    /* A scoped draft ("/crypto btc") is not a symbol: open the best match
       of that asset type, or do nothing until the type-ahead has one. */
    if (parseAssetTypeScope(typed)) {
      if (remoteFresh && remote[0]) go(remote[0].symbol);
      return;
    }
    const resolved = await resolveSymbolDetailed(typed);
    if (!resolved.symbol) return;
    if (resolved.known === false) {
      setNotice({
        typed: typed.trim(),
        symbol: resolved.symbol,
        suggestions: resolved.suggestions,
      });
      setOpen(false);
      return;
    }
    go(resolved.symbol);
  };

  const removeSymbol = (sym: string) => {
    const next = normalizeSymbolInput(sym);
    removeRecentSymbol(next);
    setRecent(listRecentSymbols());
    if (next === normalizeSymbolInput(symbol)) {
      setDraft("");
      navigate(`/fn/${code}`);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setOpen(true);
      setActive((i) => (options.length ? (i + 1) % options.length : -1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setOpen(true);
      setActive((i) => (options.length ? (i <= 0 ? options.length - 1 : i - 1) : -1));
    } else if (e.key === "Escape") {
      if (open) e.stopPropagation();
      setOpen(false);
      setActive(-1);
    } else if (e.key === "Enter" && open && active >= 0 && options[active]) {
      /* A highlighted option is an exact pick — open it as is. */
      e.preventDefault();
      go(options[active].symbol);
    }
  };

  return (
    <div className="symbol-bar-host">
      <span className="symbol-bar-host__label">Symbol</span>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit(draft);
        }}
        className="symbol-bar-host__form"
      >
        <input
          value={draft}
          onChange={(e) => {
            setDraft(e.target.value);
            setOpen(true);
            setNotice(null);
          }}
          onFocus={() => setOpen(true)}
          /* Delay so a click on an option lands before the list closes. */
          onBlur={() => window.setTimeout(() => setOpen(false), 120)}
          onKeyDown={onKeyDown}
          placeholder="Ticker or company"
          aria-label="Symbol"
          role="combobox"
          aria-expanded={open && options.length > 0}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={open && active >= 0 ? `${listId}-${active}` : undefined}
          className="symbol-bar-host__input"
          autoComplete="off"
          spellCheck={false}
        />
        <button type="submit" className="symbol-bar-host__go">
          GO
        </button>
        {open && options.length > 0 && (
          <ul
            id={listId}
            role="listbox"
            aria-label="Symbol suggestions"
            className="symbol-bar-suggest"
            data-testid="symbol-bar-suggest"
          >
            {options.map((item, i) => (
              <li
                key={item.symbol}
                id={`${listId}-${i}`}
                role="option"
                aria-selected={i === active}
                className={`symbol-bar-suggest__item${i === active ? " is-active" : ""}`}
                /* mousedown, not click: fires before the input's blur */
                onMouseDown={(e) => {
                  e.preventDefault();
                  go(item.symbol);
                }}
                onMouseEnter={() => setActive(i)}
              >
                <span className="symbol-bar-suggest__symbol">{item.symbol}</span>
                <span className="symbol-bar-suggest__name">{item.name ?? ""}</span>
                {item.exchange && (
                  <span className="symbol-bar-suggest__venue">{item.exchange}</span>
                )}
              </li>
            ))}
          </ul>
        )}
      </form>

      {notice && (
        <div className="symbol-bar-notice" role="status" data-testid="symbol-bar-notice">
          <span className="symbol-bar-notice__text">
            No US-listed company matches “{notice.typed}”.
          </span>
          {notice.suggestions.map((s) => (
            <button
              key={s.symbol}
              type="button"
              className="symbol-bar-notice__pick"
              title={s.name ? `${s.symbol} — ${s.name}` : s.symbol}
              onClick={() => go(s.symbol)}
            >
              {s.symbol}
              {s.name ? <span> {s.name}</span> : null}
            </button>
          ))}
          <button
            type="button"
            className="symbol-bar-notice__anyway"
            data-testid="symbol-bar-open-anyway"
            title="The directory covers US listings only — open the symbol as typed"
            onClick={() => go(notice.symbol)}
          >
            Open {notice.symbol} anyway
          </button>
        </div>
      )}

      <div className="symbol-bar-host__recents">
        {recent.slice(0, 6).map((s) => (
          <span
            key={s}
            className={`symbol-bar-chip${s === symbol ? " symbol-bar-chip--active" : ""}`}
          >
            <button
              type="button"
              /* A recent is a symbol that was already opened — no advice. */
              onClick={() => go(s)}
              className={`symbol-bar-chip__btn${s === symbol ? " symbol-bar-chip__btn--active" : ""}`}
              title={`Open ${s}/${code}`}
            >
              {s}
            </button>
            <button
              type="button"
              aria-label={`Remove ${s}`}
              onClick={(e) => {
                e.stopPropagation();
                removeSymbol(s);
              }}
              className="symbol-bar-chip__remove"
              title={`Remove ${s}`}
            >
              x
            </button>
          </span>
        ))}
      </div>

      <div className="u-inline-flex u-items-center u-gap-6">
        <Pill tone="accent" withDot={false}>
          {code}
        </Pill>
      </div>
    </div>
  );
}
