# Changelog

All notable changes to showMe are documented here. This project follows
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- **TRAN — optional call transcripts from Equibles.** With an `EQUIBLES_API_KEY`
  (Preferences or environment), TRAN shows the call as speaker turns with offsets.
  Without a key, or when the provider has no such call, is rate limited or fails,
  TRAN shows the SEC 8-K release as before.
  The pane marks these answers as delayed, labels a company-filed summary as one, and
  says when a recording is partial, presentation-only or from an older quarter.
- **Fincept parity programme:** every gap found in a screen-by-screen audit of Fincept
  Terminal that can be built without a paid feed, a signed account or a new dependency is
  built (411 of 430; 16 blocked, 3 out of scope). A shared chart kit, 63 new functions and
  keyless live sources; see `docs/audit/fincept-parity-report.md`.
- **Chart engine — drawing tools:** twelve new tools next to the horizontal
  line, trend segment and Fibonacci retracement: vertical line, ray, extended
  line, horizontal ray and segment, price channel (with midline), parallel
  lines, rectangle, circle, triangle, note and price tag. A drawing in
  progress is previewed under the cursor; a click selects a drawing, a drag
  moves it or reshapes it by an anchor, and Delete or the right-click menu
  removes it.
- **Chart engine — studies:** KDJ, DMI (with ADXR), Awesome Oscillator, TRIX,
  DMA, Momentum, BIAS, PSY, BRAR, CR, Volume Ratio, Ease of Movement, Price
  Volume Trend, DEMA, TEMA, Hull MA, BBI, Average Price and automatic support /
  resistance (44 studies, up from 25). VWAP gains a session / week / month
  anchor and σ bands; pivot points gain Fibonacci, Camarilla and Woodie types.
- **Chart engine — view:** hollow and hollow-up candle styles, a last-price
  line with an axis tag, high / low marks for the visible window, scroll-to-
  latest and zoom buttons, a right-click chart menu, and locked position
  lines plus buy / sell-at-price hooks for panes that host a ticket.
- **Chart — history:** scrolling back to the oldest loaded bar loads the
  previous page (`GET /api/bars` takes a new `before` cursor), so the past is
  no longer cut off at the 300 newest bars.

- **Symbol search by company name.** Every function's symbol box now
  searches listed companies by ticker and by name ("apple" → AAPL, "bank of
  america" → BAC) and shows the name and exchange next to each suggestion;
  known coins are offered alongside. The list is the SEC's public directory
  of about ten thousand US-listed issuers, downloaded once and cached for a
  week (`GET /api/symbol/search`; `/api/symbol/resolve` now reports `known`,
  `name` and `suggestions`). A ticker or company name with no US listing is
  no longer opened silently: the bar says so, offers the nearest companies
  and an explicit "open anyway". Symbols outside the directory's scope
  (crypto, FX, futures, indices, venue-suffixed tickers such as `THYAO.IS`)
  are never flagged.

### Changed
- **Chart:** clicking a drawing selects it instead of deleting it.
- **Chart:** pivot points are built from the previous completed period (prior
  day on intraday bars, prior month on daily bars) instead of the forming bar.
- **Chart — live edge:** the chart can be dragged toward the future and keeps
  that right margin; a refresh no longer snaps the newest candle back to the
  right edge. When a new bar arrives the view advances with it, and a view
  parked in history stays where it is.
- **Chart:** the price scale follows the bars in view while scrolling and
  zooming sideways; it is handed to the user only after a deliberate vertical
  drag or a zoom on the price axis (Fit hands it back).
- **Chart size:** every price chart (GP, HP, DES, CHGS, TECH and the WEI chart
  dialog) sits in a resizable frame — drag the bottom edge, the right edge or
  the corner grip; double-click the grip to reset. Each function remembers
  the size it was last given. Until a frame is dragged its height is a share
  of the window and follows window resizes; a height-only drag keeps the
  chart spanning its column instead of freezing its width. The DES chart was
  a 170 px strip.
- **Symbol box:** suggestions follow what is typed (exact ticker, then prefix
  matches from recents and the S&P 500 catalog) instead of one fixed list.
- **Home:** panels are sized to their content and the page scrolls instead of
  clipping (quick functions showed 94 of 259 px). The market-mood card has the
  same header as every other panel, the first-run options sit side by side,
  and the masthead is one row: the duplicate command field and runtime pills
  are gone.
- **Shell:** the titlebar shows the runtime pill only when the runtime needs
  attention; the status bar no longer prints the function count or the engine
  folder path (Preferences → Data still shows it).
- **Functions panel:** the collapsed panel opens only after the pointer rests
  on the window edge, slides in, waits briefly before closing when the
  pointer leaves, and stays open while its search box has focus.

### Fixed
- **Chart:** indicator lines are drawn in their own colors (theme color
  variables were passed to the canvas unresolved and ignored).
- **Chart:** pivot levels are drawn on the price pane (they were computed but
  never painted).
- **Chart:** candles no longer run through open indicator panes; the price
  scale now maps into the price pane only.
- **Chart:** in resizable frames the crosshair, the price under the pointer
  and every drawing line up with the cursor (the canvas was sized from a
  taller box and squeezed).
- **Chart:** the last-price label stays on the newest bar when the view is
  scrolled back, and the MACD histogram is colored by sign.
- **Symbol search:** a ticker typed in lower case is the same ticker. `meta`,
  `nvda`, `aapl` used to open `METAUSDT`, `NVDAUSDT`, `AAPLUSDT`: lower-case
  input was treated as a coin name and matched against Binance's equity
  perpetuals. Applies to every function's symbol box and to routed commands.
  Known coins (`btc`, `bitcoin`, `pepe`) and explicit pairs still resolve.
  A listed company is also decided before coin-name discovery, so a company
  name ("tesla") can no longer come back as an exchange's equity perpetual.
- **Chart:** a pair that trades only as a Binance USD-M perpetual now loads
  bars from the futures klines instead of showing "No bars".
- **Chart frame:** a remembered width is no longer overwritten when the pane
  is hidden or the window is temporarily narrower.
- **Chart drawings stay on their candles.** A drawing was remembered by bar
  position, so it slid a few candles every time the chart was reopened (the
  loaded window had moved on) and landed on unrelated candles after a
  timeframe change. Each anchor now remembers the moment in time it sits on
  and is re-placed from that whenever the bars change — reload, older
  history paging in, another timeframe. Drawings saved before this keep
  their position and adopt a time on first load.

## [0.4.0] - 2026-11-29

### Added
- **The Windows installer ships Awareness.** It bundles the `awareness-markets`
  sidecar, and the installed app starts it on demand on 127.0.0.1:8086 with its
  store and model cache in `%LOCALAPPDATA%\showme\awareness`. The first run
  downloads the language models (about 900 MB); until they are loaded, the news
  panes say so, and each headline's sentiment chip names the model that scored
  it.
- **CACS:** a market-wide dividend and split calendar: US listings mainly from
  Zacks (Nasdaq also contributes), Borsa Istanbul dividends and bonus issues
  from KAP. An optional market-cap floor says how many rows it hid for having
  no market cap.
- **TOP quality gate panel:** how many news items of the last N hours passed,
  were held back or were rejected, and the reasons.
- **News rows:** publisher tier and author, a substance badge, an attributed
  summary, the number of independent sources and why the row is shown. The
  story drawer loads the whole story (members and sources) from Awareness and
  shows tier, substance, the attributed summary, the source count and the
  quality reasons.
- **Sentiment:** MSENT shows the Awareness market regime with its components
  and CFTC positioning; SOSC shows a symbol card.
- **Calendars:** ECO shows each release's state and surprise against the
  forecast, prediction-market implied median and mean where a contract exists,
  and flags rows whose source stopped updating. ERN shows date status. IPO lists
  priced, filed and withdrawn deals and names deals whose date passed with no
  update. Borsa Istanbul (KAP) disclosures appear in EVTS, CACT and ERN; KAP
  report deadlines appear in EVTS and ERN.
- **Health strip:** each pane shows the freshness of its own datasets. On the
  calendar panes (CACS, CACT, DVD, ECO, ERN, EVTS, IPO) it warns only about
  providers that back rows of the answer; a down provider that backs none is a
  coverage note.
- **News language models:** when Awareness reports its news pipeline, FinBERT
  sentiment or learned relevance models as degraded, the news panes warn with
  Awareness's own reason; while the models load they show a muted note.

### Changed
- INSTANT and SOSC read Awareness only, and the SEC filing archive reads
  Awareness filings. X scraping is off by default, and the X and StockTwits
  impersonation paths are gone.
- The Home brief and the Home newsflow drop any line without a publisher or a
  working link; the BRIEF pane marks a link-less item "no link provided".

### Fixed
- When Awareness was not running yet (the first open of the app), the first
  news pane could show "provider_unavailable" with an internal lock error
  while showMe started Awareness: autostart now works from every event loop,
  launches the service once, and makes concurrent callers wait for it.
- An app started within two minutes of boot (for example at login) could not
  autostart Awareness until that time had passed.
- IPO also queried SEC filings without a row limit, so the calendar's default
  2,000-row cap cut them off; it now reads the IPO calendar only.
- CACT dropped every Zacks split; split ratios are read correctly now.
- ERN's default $10B market-cap floor left the week empty because the Zacks
  market cap (in millions) was not read.
- MSENT froze the page: its watchlist listener reloaded the watchlist in an
  endless loop.
- Times no longer say "ago" twice, gate reasons are readable labels, counts say
  "1 report", and a long provider error is one short line.

### Known limits
- The Borsa Istanbul dividend calendar stays sparse until KAP disclosures carry
  payment dates.
- Yahoo corporate data is down (HTTP 429) and is not worked around; panes say
  when coverage from it is missing.
- The podcast archive still reads its RSS feeds directly. TRAN reads earnings
  press-release text straight from SEC EDGAR, because Awareness serves filing
  metadata but not document bodies, and labels that path.
- No X (Twitter) sentiment model and no macOS build in this release.

## [0.3.1] - 2026-11-11

### Fixed
- **Flowmap:** a cancelled WebSocket connection no longer leaves its hub
  session and upstream feed open with no client attached.
- **MGN:** a crypto pair with no product marker is still margined at the spot
  rate, and the row and a warning now say that spot was assumed.
- **Live audit tool:** each function is sent its required inputs, so honest
  "input required" answers are no longer graded RED.
- Backend lint is clean; date-bound GEX and TCA tests and a test that left
  another project's virtualenv on `sys.path` were fixed.

## [0.3.0] - 2026-11-09

### Added
- **Awareness data backbone.** News, sentiment, economic and corporate
  calendars, holidays, exchange sessions and SEC filings now come from the
  Awareness service (http://127.0.0.1:8086, autostarted from
  `SHOWME_AWARENESS_HOME`, default `~/awareness`). TOP, NI, CN, NALRT, NSE,
  SOSC, MSENT, ECO, MEET, EVTS, DVD, CACT, TRDH, ERN, IPO and LITM read it;
  every headline names its publisher, tier, quality verdict and sentiment
  model, and low-quality or unsourced items stay out of top stories.
- **Home page:** Newsflow and Brief are built from sourced Awareness rows;
  the brief no longer falls back to illustrative demo headlines.
- First Windows installer (NSIS, x64).

### Changed
- BRIEF takes a `sections` input with a per-section limit; LITM takes a
  months lookback and labels litigation and governance items apart.
- `/api/fn` no longer injects agent-probe defaults into routed calls.


### Fixed
- **D phase: function truth audit fixes (branch `fix/foundation-audit`).** 626
  audited findings were fixed and verified across seven fix waves, and about 40
  more were fixed by hand afterwards. The full write-up is in
  `docs/audit/d-phase-delivery.md`. Main changes:
  - **The `/api/fn` route no longer overrides function defaults.** The agent
    probe profile (limit 6, 120 days, peer list, news query, 3 s fetch budget)
    used to replace each function's own defaults. The route now reports what it
    filled in as `routeDefaults`, and `inputEcho` shows only what the caller
    sent.
  - **No generated data anywhere.** CORR's reference series, WETR's
    "seasonal model" and TRA's template history were generated price and
    weather paths. They are gone, along with the panes' Ref, Modeled and MODEL
    switches.
  - **Honest states everywhere.**
    - Quotes without an exchange time are refused.
    - Previous-close checks use the exchange trade day.
    - A yield below the same-month UST average is not treated as a credit
      spread, so SRSK can no longer report a negative default probability.
    - FINRA and EIA data carry their own dates.
    - Error messages are never empty (about 250 sites).
    - Provider links become clickable only when they are http(s) URLs.
  - **New audit check and lower ratchets.** A new T10 offline-honesty audit is
    ratcheted at 0 red findings over 142 functions. The truth-audit ratchet went
    from 522 to 411.
- **FinBERT bear-listed contrarian headlines ("cycle bottom may already be
  in at $56K").** FinBERT scores the tone of the words, not the direction a
  headline argues for, so completed-bottom calls and fear-pivot headlines
  ("traders braced for a total wipeout but Bitcoin had other plans") landed
  in the CN/NI BEAR bucket — built from bear-market vocabulary ("bottom",
  a price anchor far below spot) despite making a bullish claim. A new
  deterministic corrector (`showme/contrarian.py`) now runs inside
  `stamp_items`: whitelisted completed-bottom / fear-pivot phrasings flip a
  neg verdict to pos with a score floored at 0.6 (clears the UI bull
  bucket), pos/neu rows are never touched, and flipped rows are visibly
  stamped `sentiment_model="finbert+contrarian"` + `sentiment_note` so a
  corrected row never masquerades as raw model output. All news handlers
  (CN, NI, TOP, BRIEF, SOSC, TSAR, instant) inherit the fix. Covered by
  `tests/test_finbert_contrarian.py`.
- **DES rendered empty placeholder cells instead of nothing.** When the
  provider had no fundamentals for an instrument (the owner's XAU/YHD run), the
  pane showed a seven-cell fundamentals strip of "—" cards, a Snapshot card
  full of "—" rows, and a "Provider did not return a business summary."
  dead-end — a wall of blank space. Metrics, snapshot rows and the summary card
  with no provider value are now omitted entirely; only real data renders (the
  crypto "∞" max-supply sentinel is preserved). The index branch behaves the
  same way when its bars are unavailable. Covered by
  `DES.missing-data.test.tsx`.
- **BTFW was not a walk-forward backtest.** `backtest_framework.py` was
  docstring'd "Walk-forward backtest framework", BTFW shipped
  `"methodology": "Single-symbol walk-forward backtest"` to the user, and the
  seed advertised a stitched out-of-sample equity curve — but `Backtest.run()`
  was a single in-sample pass with no train/test split anywhere. Real
  walk-forward is now implemented: sequential folds, parameters fitted on the
  train slice only, results reported from the test slices, a per-fold leakage
  tripwire, and worst-fold reporting.
- **BTFW's P&L was dimensionally wrong**, so every Sharpe / CAGR / Calmar /
  drawdown it reported was meaningless. Equity was marked as
  `cash += pos * (price - last_price)` — the P&L of one share — while the fee
  was charged on a ~$10,000 notional. Position size is now an explicit fraction
  of equity and both the mark and the fee use that same basis. Regression tests
  pin that a +1% move on a long is exactly +1% equity and that round-trip cost
  equals the configured bps on the notional actually traded. **Any BTFW result
  recorded before this change should be discarded.** BMTX and BTUNE share the
  engine and were equally affected.
- **CI had been red on every run.** The `rust` job died in `tauri_build::build()`
  on a resource glob pointing at a gitignored sidecar directory CI never builds;
  `npm ci` died on a `vitest` / `@vitest/coverage-v8` peer conflict left by an
  incomplete dependency bump; four backend tests depended on a third-party
  install present only on the author's machine, one made a live World Bank call,
  and one had hardcoded dates that aged past a 45-day freshness filter.
  `e2e-smoke` and `e2e-audit` had consequently never executed a single step.
- **Repo-wide bug hunt (10 parallel audit agents + sequential fix waves).** A
  full-tree review of the Rust shell, the Python sidecar (server routes,
  engine core, data sources, all ~141 functions) and the React UI surfaced 171
  defects; ~145 are fixed in this change. Highlights, by severity: WebAuthn
  authentication is now verified server-side (it previously trusted a
  client-posted `{"ok": true}`, letting anyone authenticate as any user);
  Alpaca partial closes send `qty` as a query parameter (the JSON body was
  ignored, liquidating the whole position) and stored credentials are actually
  used, gated by their permissions. The BETA function no longer fabricates a
  seed-derived beta on provider failure — the fake value flowed into the
  WACC/DCF/DDM chain tagged "live"; the strict-zero gate was likewise restored
  across EE surprise scaling (×100 on small prints), CORR's synthetic series
  (dropped from the live matrix instead of mixed in), MAP/HVT fallback rows and
  the ASK briefing scanner (real scan instead of index-modulated fake
  signals). Paper-trading money paths were repaired: market orders without a
  price hint are rejected instead of filling at 0.0, position flips realize
  the closed leg, the duplicated entry fee is gone, and REBA no longer
  computes crypto liquidation quantity as notional/1. The sidecar's WS
  gap-fill no longer poisons the candle cache with out-of-order duplicates,
  StateStore writes are lock-protected (a write race could corrupt state.json
  and wipe all positions on restart), and the Rust shell gained
  char-boundary-safe log truncation (a >4 KB multi-byte message aborted the
  whole app), sidecar crash-restart with a shutdown flag (no orphaned
  processes holding the DuckDB lock), and window-state persistence on Cmd+Q.
  Blocking calls (Whisper, FinBERT, HF classify, PEOP, crypto-alias network
  resolution, Alpaca/IBKR SDK) moved off the event loop. Windows development
  got utf-8 catalog/store loaders, APPDATA-correct portfolio state and the
  NSIS bundle config. The UI gained chart symbol-swap state restoration with
  fetch-race guards, a readable custom light preset, UTC parsing for naive
  datetimes (news ordering was off by the local UTC offset), and the INSTANT
  squawk no longer lags one poll cycle behind the visual flash. Backend 3277,
  UI 3624 and Rust 25 tests green after the change.

### Changed
- BTFW now emits `oos_equity_curve`, `per_step_metrics` and an out-of-sample
  `summary` (including `worst_fold`) — the fields its manifest declared but the
  implementation never produced. `equity_curve` remains as an alias.
- BTFW's no-backtest path no longer reports invented metrics (it shipped a
  hardcoded `sharpe: 1.18`, `max_drawdown: -0.061`, `trades: 8`); the payload is
  now flagged as a placeholder with null metrics.
- BMTX and BTUNE state plainly that their rankings are in-sample.
- `no-undef` and `react-hooks/exhaustive-deps` re-enabled in the UI ESLint
  config, with the ambient-type and Node globals eslint was missing declared so
  the rules produce signal rather than noise.

## [0.1.1] — 2026-06-03

First release where the in-app version, the bundle/DMG version, and the
GitHub release tag are all aligned. (The `v0.1.0` cut shipped with an
internal `0.0.1` bundle version; this release fixes that mismatch.)

### Added
- **32 "garbage" stub functions converted to real keyless live data**, judged
  against each function's own info-button claim. Backend now sources real data
  from yfinance, SEC EDGAR/EFTS, US Treasury FiscalData, World Bank, IMF
  DataMapper, Binance, CoinGecko, mempool.space, Polymarket, NASA GIBS,
  Open-Meteo, FINRA, GDELT and FinBERT — returning honest `provider_unavailable`
  / empty on outage instead of fabricated constants.
- **9 bespoke React panes** wired into the renderer registry:
  CRPR, DEBT, IVOL, OVDV, MICRO, AIM, TCA, SAT, POLY.
- **showme-promo-video**: a Remotion (React/TS) promo-video project (source only;
  rendered media and `node_modules` are gitignored).

### Fixed
- **TCA**: pop `symbol` and `benchmark` from `inner_params` before calling
  `_execute_inner` (prevented a duplicate-argument failure).
- **Bots/portfolio**: corrected exit-fallback quantity matching, auto-heal of
  store ID ↔ filename mismatches, sizing-validation fixes, broker-connection
  leak on unregister, and preservation of `closed_trades_log` on PUT; tick
  interval is now auto-derived.
- **ECFC / SOSC / DARK / DPF / BRIEF / PVAR** data-source correctness fixes
  (IMF WAF bypass + ISO2→ISO3 map, GDELT query syntax + 429 backoff, fresh
  weekly FINRA ATS data, real dark-pool % from volume, composed briefings,
  real parametric VaR/ES).

### Changed
- **Performance**: `GP`/`HP` endpoints gained a `deep_history` parameter
  (default `False` under audit); `SPLC`/`BRIEF`/`ICX` timeouts tuned and
  redundant FinBERT batching removed to avoid function-quality audit timeouts;
  bond `DEBT` now fetches World Bank sovereign-debt exposures concurrently.
- Renamed `TRAN` → `TXNS` to avoid a namespace collision (code, tests, docs).
- Aligned RSI calculations with the negation pattern; added a `BotRecord`
  symbol-field validator and `StrategySpec.equals_approximately` tolerance
  validation (must be finite and positive).

### Security / Hardening
- Public-readiness pass: SSRF guard in `transcription.py`, file-read
  containment, and a clean semgrep + gitleaks scan over the change set.

### Maintenance
- Merged dependency updates across the Cargo and npm trees (multiple Dependabot
  PRs) and a repository-history cleanup pass.

### Tests
- 2133 backend tests green (0 fail / 9 skip) plus 28 new "de-garbage" test
  files; added `test_portfolio_route.py` covering the manual-close route and a
  root `test` script; UI typecheck clean.

[0.1.1]: https://github.com/nazmiefearmutcu/showMe/releases/tag/v0.1.1
[0.1.0]: https://github.com/nazmiefearmutcu/showMe/releases/tag/v0.1.0
