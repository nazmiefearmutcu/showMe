# Fincept parity backlog

Generated from the verified screen-by-screen audit of Fincept Terminal
(`D:\fincept-ref\src`, 57 screens, 16 groups; every missing/weaker claim was
checked by an independent verifier that tried to refute it). Regenerate with
`python gen_backlog.py` after updating the status map.

**430 gaps** — done 83, partial 19, won't do 0, open 328. 141 audited features are already at parity or ahead in showMe.

Priorities: P0 charting/visual core · P1 user-facing visuals & analytics · P2 data breadth & platform · P3 polish.

## Charts (9; done 8)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P0 | `charts-live-forming-bar` | Tick-driven forming candle (live high, low, close) | done | Chart.tsx tick fold — /ws/quote ticks move the forming candle; poll reconciles |
| P0 | `charts-position-line` | Open-position entry price line on chart | done | GP/HP/TECH/DES/CHGS via useChartTrading — every account's positions + working limit/stop levels |
| P1 | `charts-autoscale-levels` | Y-axis autoscale includes overlay levels and position lines | partial | renderer fitPriceToVisible — position and order levels included; pivot / S-R overlays deliberately not (would flatten candles) |
| P1 | `charts-depth-cumulative` | Cumulative bid/ask depth area chart with mid and spread marker | done | MICRO |
| P1 | `charts-position-card` | Draggable on-chart position card with live P&L and EXIT button | done | ChartPositionCard — draggable, collapsible, live or broker mark labelled, Close via re-type confirm |
| P1 | `charts-timezone` | Chart time axis timezone | done | chart/timezone.ts — app setting / exchange / UTC / 19 cities, per-exchange auto zone |
| P1 | `charts-trade-at-price` | Right-click Buy/Sell at the cursor price | done | ChartTradeTicket — limit/stop chosen from click side, broker symbol mapping, confirm gate |
| P2 | `charts-add-to-watchlist` | Add charted symbol to watchlist from the chart menu | done | useChartTrading -> lib/watchlist |
| P2 | `charts-crosshair-time-tag` | Crosshair time tag, intersection dot and last-price tag hiding | done | renderer.ts — full date/time tag in the chosen zone |

## Trading & order flow (23; done 3)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P0 | `trading-crypto-depth-area-chart` | Cumulative bid/ask depth area chart | done | MICRO |
| P1 | `trading-alerts-background-monitor` | Background alert watches with cooldown, edge trigger, history and test fire | open |  |
| P1 | `trading-algo-deploy-and-supervision` | Algo deployment to paper or live with loss and order caps | open |  |
| P1 | `trading-approval-queue-semi-auto` | Semi-automatic order approval queue | open |  |
| P1 | `trading-basket-and-broadcast-orders` | Basket orders and multi-account broadcast execution | open |  |
| P1 | `trading-crypto-imbalance-signal-history` | Order-book imbalance time series and signal log | done | MICRO |
| P1 | `trading-crypto-order-entry-margin` | Crypto order entry with leverage, margin mode, reduce-only and limit from book | open |  |
| P1 | `trading-crypto-time-and-sales-tape` | Time and sales trade tape | done | MICRO |
| P1 | `trading-equity-market-depth` | Equity market depth with cumulative bars, spread band and imbalance footer | open |  |
| P1 | `trading-indicator-breadth` | Indicator set for rules and charts | open |  |
| P1 | `trading-kill-switch` | Kill switch: stop algos, reject queue, cancel orders, square off | open |  |
| P1 | `trading-paper-trading-engine` | Persistent paper portfolios with margin, fills and mark-to-market | open |  |
| P1 | `trading-pre-trade-risk-gate` | Pre-trade risk limits and blocked symbols | open |  |
| P1 | `trading-strategy-builder-and-backtest` | Strategy builder with entry and exit rules and single-click backtest with metrics and equity curve | open |  |
| P2 | `trading-broker-adapter-breadth` | Broker adapter breadth, including Indian equity brokers | open |  |
| P2 | `trading-equity-order-entry-product-types` | Equity order entry with product types, lot size and margin preview | open |  |
| P2 | `trading-options-strategy-builder` | Multi-leg option strategies with execution as a basket | open |  |
| P2 | `trading-order-status-streaming` | Live order and fill updates from broker streams | open |  |
| P2 | `trading-paper-portfolio-replication` | Replicate a live portfolio into paper | open |  |
| P2 | `trading-scanner-universe` | Rule-based scanner over a universe | open |  |
| P2 | `trading-smart-order-target-position` | Target-position smart order with per-symbol lock | open |  |
| P3 | `trading-order-latency-tracking` | Per-order latency stages and per-broker stats | open |  |
| P3 | `trading-watchlists` | Named watchlists with live change and filter | open |  |

## Derivatives & pricing (26; done 20)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P0 | `deriv-oi-by-strike-chart` | Open Interest by Strike bar chart (CE OI vs PE OI per strike) | done | OMON |
| P1 | `deriv-builder-greeks-pop-margin` | Strategy ribbon: premium, max profit, max loss, breakevens, POP, delta, gamma, theta, vega, margin | done | OSA |
| P1 | `deriv-cds-pricer` | CDS pricer: value to protection buyer, upfront points, risky PV01, par spread, hazard rate, survival | done | SWPM / CDSW (new) |
| P1 | `deriv-chain-oi-bars-itm` | Option chain table with in-cell OI bars and ITM shading | done | OMON |
| P1 | `deriv-fii-dii-flows` | FII and DII daily net flows: buy, sell, net table and daily net flow bar chart | open |  |
| P1 | `deriv-intraday-oi-chart` | Intraday OI history chart (CE and PE OI over session for one strike) | done | OMON |
| P1 | `deriv-irs-pricer` | Interest rate swap pricer: swap value, par swap rate, fixed and floating leg PV | done | SWPM / CDSW (new) |
| P1 | `deriv-iv-percentile-rank` | IV percentile / IV rank of current ATM IV over 30-day history | done | OMON |
| P1 | `deriv-max-pain-profile` | Max pain profile chart (total writer pain per strike, minimum highlighted) | done | OMON |
| P1 | `deriv-multi-straddle-premium` | Multi-straddle synthetic premium chart (several straddles and strangles intraday) | done | OSA |
| P1 | `deriv-oi-buildup-classifier` | OI build-up table: long build-up, short build-up, short covering, long unwinding per strike | done | OMON |
| P1 | `deriv-option-chain-screener` | Option-chain screener: filter strikes by IV band, distance from ATM, minimum CE/PE OI | done | OMON |
| P1 | `deriv-option-iv-from-market-price` | Implied volatility solved from a market option price (Black-Scholes) | done | OVME / YAS |
| P1 | `deriv-payoff-target-day-curve` | Payoff chart with expiry P&L, dashed target-day P&L (T+N slider), spot marker, profit and loss area fill | done | OSA |
| P1 | `deriv-pcr-kpi` | Put-call ratio (PCR) and max-pain header KPIs | done | OMON |
| P1 | `deriv-quantlib-explorer` | QuantLib endpoint explorer: about 600 endpoints in 20 modules with generated parameter forms and table, line-chart and JSON results | open |  |
| P2 | `deriv-alt-pricing-models` | Alternative option pricers: American binomial, Bachelier normal model, Black-76 | done | OVME / YAS |
| P2 | `deriv-black76-futures-iv` | Black-76 implied vol and price for options on futures (bisection IV solver) | done | OVME / YAS |
| P2 | `deriv-bond-price-ytm-calc` | Bond price and YTM calculators: clean, dirty, accrued, Macaulay and modified duration, convexity, next coupon | done | OVME / YAS |
| P2 | `deriv-broker-chain-breadth` | Multi-broker and multi-exchange option chain sources (Indian NFO via brokers, US OPRA via Databento) | open |  |
| P2 | `deriv-chain-order-ticket` | Buy or sell ticket from a chain row (market or limit, MIS or NRML, lots, paper vs live gate) | open |  |
| P2 | `deriv-fx-vanilla-pricer` | FX vanilla option pricer (Garman-Kohlhagen) with foreign notional and per-unit results | done | OVME / YAS |
| P2 | `deriv-sabr-local-vol` | SABR smile fit and local-volatility surface | open |  |
| P2 | `deriv-straddle-simulator` | Intraday short ATM straddle simulator with re-centring, P&L series, trade log and summary | open |  |
| P2 | `deriv-strategy-library-paper-trade` | Named strategy library (save, load, delete) and paper-trade all active legs | done | OSA |
| P2 | `deriv-strategy-templates-width-shift` | Strategy templates with width, shift and lots parameters, plus add-leg | done | OSA |

## Surfaces (35; done 10)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P0 | `surface-3d-renderer` | 3D surface renderer with drag-rotate and wheel-zoom | done | IVOL / OVDV |
| P0 | `surface-gc3d-yield-curve` | Yield curve surface (tenor by time) in 3D | done | GC3D / CRVF |
| P0 | `surface-line-multi-series` | Line view with multiple named curves, legend, axis titles and categorical x labels | partial | GC3D / CRVF — surface-line-multi-series: the kit's line hover shows the nearest point only, so the CRVF hover does not list every curve at the cursor. The CRVF table does lis |
| P0 | `surface-view-switcher` | 3D, TABLE and LINE view switch with capability-driven fallback | partial | IVOL / OVDV — surface-view-switcher: SurfaceView hides unsupported views instead of showing them disabled with a reason (kit behaviour, not changed) |
| P1 | `surface-bond-spread` | Bond spread surface (rating by maturity) | open |  |
| P1 | `surface-catalogue` | Surface catalogue grouped into 7 categories with accent colours and per-surface tier | open |  |
| P1 | `surface-commodity-forward-curve` | Commodity forward curve (contract month by settlement date) | open |  |
| P1 | `surface-csv-import` | CSV import for every surface with per-surface column schemas | open |  |
| P1 | `surface-greeks` | Delta, gamma, vega and theta surfaces across strike and expiry | done | IVOL / OVDV |
| P1 | `surface-inflation-breakeven` | Inflation expectations surface (breakeven by tenor and time) | done | GC3D / CRVF |
| P1 | `surface-real-yield` | Real yield (TIPS) surface by maturity and time | done | GC3D / CRVF |
| P1 | `surface-var` | VaR surface (confidence by horizon) | open |  |
| P1 | `surface-vol-surface-equity` | Equity implied vol surface (strike by expiry) | partial | IVOL / OVDV — surface-vol-surface-equity: no IV method selector (Brent, bisection, Newton); the provider IV is shown with a method note |
| P2 | `surface-beta` | Rolling beta surface (horizon by date) | open |  |
| P2 | `surface-commodity-vol` | Commodity realised volatility surface | open |  |
| P2 | `surface-control-panel` | Control panel: symbol with spot readout, dataset picker, lookback presets (1D, 5D, 1M, 3M, 1Y), start and end dates, strike window, DTE range, IV method | partial | IVOL / OVDV — surface-control-panel: lookback presets and date range not implemented (no historical chain); basket input not implemented |
| P2 | `surface-crack-spread` | Crack and crush spread curve | open |  |
| P2 | `surface-csv-export` | CSV export of the displayed surface | done | GC3D / CRVF |
| P2 | `surface-data-inspector` | Data inspector: raw tables by tab, lineage block, status log and raw response modal | open |  |
| P2 | `surface-drawdown` | Rolling drawdown surface across windows | open |  |
| P2 | `surface-forward-rate` | Forward rate surface (start tenor by forward period) | done | GC3D / CRVF |
| P2 | `surface-fx-forward-points` | FX forward points surface (pair by tenor) | open |  |
| P2 | `surface-implied-dividend` | Implied dividend yield surface from put-call parity | done | IVOL / OVDV |
| P2 | `surface-liquidity` | Liquidity heatmap (open interest and volume across strike by expiry) | done | IVOL / OVDV |
| P2 | `surface-metrics-strip` | Metrics strip for the displayed surface (count, min, max, mean, median, std, skew, kurtosis) | partial | GC3D / CRVF — surface-metrics-strip: the metrics strip is in GC3D only, not on the shared SurfaceView (ui/src/viz off-limits), so IVOL, OVDV and CRVF do not get it. |
| P2 | `surface-monetary-policy-path` | Monetary policy path by contract month (US, from fed funds and SOFR futures) | open |  |
| P2 | `surface-pca` | PCA of basket returns (variance explained and loadings) | open |  |
| P2 | `surface-skew` | Equity IV skew surface (delta bucket by tenor) | done | IVOL / OVDV |
| P2 | `surface-stress-pnl` | Stress test PnL by scenario | open |  |
| P3 | `surface-cds-spread` | CDS spread surface (entity by tenor) | open |  |
| P3 | `surface-credit-transition-recovery` | Credit transition matrix and recovery rate surface | open |  |
| P3 | `surface-local-vol` | Dupire local volatility surface | open |  |
| P3 | `surface-ois-basis` | OIS basis surface (tenor by time) | open |  |
| P3 | `surface-swaption-capfloor` | Swaption and cap/floor volatility surfaces | open |  |
| P3 | `surface-xccy-basis` | Cross-currency basis surface | open |  |

## Portfolio (27; done 10)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P0 | `portfolio-nav-twr-benchmark-chart` | Portfolio NAV / TWR chart with benchmark overlay and cost-basis line | done | PNAV (new) |
| P1 | `portfolio-backtest-current-vs-optimal` | Buy-and-hold backtest of current vs optimal weight sets | open |  |
| P1 | `portfolio-benchmark-comparison-table` | Portfolio vs benchmark period return and excess return table | done | PNAV (new) |
| P1 | `portfolio-drawdown-curve-periods` | Underwater drawdown curve and worst-N drawdown periods table | done | PNAV (new) |
| P1 | `portfolio-holdings-tile-heatmap` | Holdings tile heatmap by weight, day change or unrealized P&L | open |  |
| P1 | `portfolio-manual-ledger-entry` | Manual buy, sell and close ledger entry with edit and delete | open |  |
| P1 | `portfolio-monthly-returns-heatmap` | Monthly returns calendar heatmap (year x month) | done | PNAV (new) |
| P1 | `portfolio-optimizer-methods` | Optimizer method and estimator breadth (HRP, inverse-vol, max-diversification, shrinkage) | open |  |
| P1 | `portfolio-relative-risk-metrics` | Alpha, beta, R-squared, tracking error, information ratio, up and down capture | done | PNAV (new) |
| P1 | `portfolio-return-distribution-histogram` | Daily return distribution histogram with VaR, CVaR and moments | done | PNAV (new) |
| P1 | `portfolio-risk-kpi-ribbon` | KPI ribbon: value, unrealized P&L, today, and risk chip grid | open |  |
| P1 | `portfolio-rolling-metrics` | Rolling volatility, Sharpe, beta and correlation series | done | PNAV (new) |
| P1 | `portfolio-sector-concentration` | Sector donut, HHI and top-3 concentration with performer cards | open |  |
| P2 | `portfolio-custom-index-builder` | Custom index builder with ten weighting methods | open |  |
| P2 | `portfolio-discrete-allocation` | Whole-share allocation from weights with leftover cash | open |  |
| P2 | `portfolio-dividend-income` | Dividend recording and portfolio dividend income | open |  |
| P2 | `portfolio-ffn-analytics-hub` | Multi-tab analytics hub: overview, benchmark, optimization, rebased, drawdowns, rolling | open |  |
| P2 | `portfolio-goal-planning` | Retirement and goal-based financial planning | open |  |
| P2 | `portfolio-macro-factor-sensitivity` | Macro indicator table and portfolio sensitivity to economic series | open |  |
| P2 | `portfolio-monte-carlo` | 1000-path Monte Carlo fan chart with probability of loss | done | PNAV (new) |
| P2 | `portfolio-multi-portfolio-import-export` | Named portfolios with JSON/CSV import, export and demo template | open |  |
| P2 | `portfolio-positions-blotter` | Sortable positions blotter with filter, sector filter and CSV export | open |  |
| P2 | `portfolio-ratio-and-daily-stats` | Portfolio ratio table with win/loss and best/worst day stats | done | PNAV (new) |
| P2 | `portfolio-row-sparkline` | Per-holding mini price sparkline in the blotter | open |  |
| P2 | `portfolio-tax-report` | Annual realized gain and loss tax report | open |  |
| P3 | `portfolio-correlation-matrix` | Holdings correlation matrix with weighted-average and extreme-pair summary | done | PNAV (new) |
| P3 | `portfolio-pme-report` | Public market equivalent (PME) report vs an index | open |  |

## Dashboard & launchpad (25; done 3)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P1 | `dash-action-center-approval-queue` | Approval queue for orders raised by AI, workflows or baskets | open |  |
| P1 | `dash-free-grid-canvas` | Free-form 12-column widget grid with drag, resize and compaction | open |  |
| P1 | `dash-kill-switch` | Cancel all open orders and square off all positions on live accounts | open |  |
| P1 | `dash-market-pulse-breadth` | Basket breadth, basket sentiment score, index rows and market-hours board | open |  |
| P1 | `dash-max-pain-oi-profile` | Max-pain profile and open-interest-by-strike bars | done | OMON |
| P1 | `dash-movers-demo-fallback` | Gainers and losers ranked inside a labelled universe | open |  |
| P1 | `dash-options-snapshot` | PCR, max pain and ATM implied volatility tile for one underlying | done | OMON |
| P1 | `dash-ticker-strip` | Scrolling price ticker of user-chosen symbols | open |  |
| P1 | `dash-trade-tape` | Live time-and-sales tape for a crypto exchange pair | done | MICRO |
| P2 | `dash-ai-quick-ask` | One-line question box on a tile that streams the LLM answer | open |  |
| P2 | `dash-crypto-top-list` | Top 9 cryptocurrencies with price and 24h change | open |  |
| P2 | `dash-crypto-ws-ticker` | Push-only crypto ticker strip from exchange WebSockets | open |  |
| P2 | `dash-fii-dii-flows` | Daily institutional net flows (FII and DII) in INR crore | open |  |
| P2 | `dash-global-refresh` | Global force-refresh of every live tile | open |  |
| P2 | `dash-macro-series-tile` | Single economic series line chart with latest value and change | open |  |
| P2 | `dash-performance-basket` | Basket performance tracker with daily and YTD returns | open |  |
| P2 | `dash-polymarket-kalshi` | Prediction-market price strips for Polymarket and Kalshi | open |  |
| P2 | `dash-template-gallery` | Six named dashboard templates with preview cards and APPLY | open |  |
| P2 | `dash-working-orders-cancel` | Working orders list with inline cancel on the tile | open |  |
| P3 | `dash-notes-recent-files` | Recent or favourite notes tile and recent-files tile | open |  |
| P3 | `dash-onboarding-tour` | Six-step guided tour of the command bar, colour links, tear-off windows and shortcuts | open |  |
| P3 | `dash-status-clock-health` | Clock UTC/local toggle, LIVE/OFFLINE, per-feed lamps, API latency, memory | open |  |
| P3 | `dash-video-streams` | Inline video player for HLS, MP4 and YouTube streams | open |  |
| P3 | `dash-web-scraper-tile` | Generic table scraper for HTML tables, JSON, CSV, TSV and RSS/Atom | open |  |
| P3 | `dash-world-map-events` | Vessel position summary and world event geography | open |  |

## Markets, watchlists, screener (23; done 0)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P1 | `markets-custom-panel-board` | User-built multi-panel market board (3-column splitter) | open |  |
| P1 | `markets-table-sort-column-visibility` | Sortable table with persisted column visibility, order and widths | open |  |
| P1 | `markets-watchlist-multi-lists` | Multiple named watchlists with sidebar | open |  |
| P1 | `markets-watchlist-quote-columns` | Full quote columns: name, open, high, low, bid, ask | open |  |
| P1 | `screener-criteria-builder` | Visual screen builder: universe pickers, criteria rows and sort | open |  |
| P1 | `screener-csv-export-provenance` | CSV export of filtered rows with provenance header | open |  |
| P1 | `screener-results-to-watchlist` | Multi-select results to watchlist, copy and backtest | open |  |
| P1 | `screener-saved-user-screens` | User-saved screens with save, replace, run and delete | open |  |
| P2 | `asia-cn-hk-realtime-board` | China A-share and HK realtime board with bare-code symbol normalization | open |  |
| P2 | `asia-cn-holders-financials-news` | CN holders, financial statements and hot-news ranking | open |  |
| P2 | `asia-endpoint-explorer` | Asia endpoint explorer: 8 categories, searchable endpoints, execute, table or JSON view | open |  |
| P2 | `asia-industry-concept-boards` | Industry and concept board ranking for CN stocks | open |  |
| P2 | `asia-northbound-margin-fund-flow` | Northbound / HSGT flow, margin financing and fund flow for CN stocks | open |  |
| P2 | `markets-panel-row-actions` | Row context menu with open-in and backtest actions | open |  |
| P2 | `markets-refresh-controls` | Refresh controls: interval selector, auto toggle, hotkeys, status badge | open |  |
| P2 | `markets-regional-equity-baskets` | Regional equity basket panels (India, China ADRs, US megacaps and others) | open |  |
| P2 | `markets-scan-consensus` | Multi-market consensus scanner with add-to-watch | open |  |
| P2 | `markets-watchlist-add-typeahead` | Symbol add with debounced name and ticker search | open |  |
| P2 | `markets-watchlist-csv-io` | Watchlist CSV import and export | open |  |
| P2 | `screener-paging-totals` | Paged results with totals and freshness line | open |  |
| P2 | `screener-results-filter-search` | Instant filter of result rows by symbol, name or sector | open |  |
| P3 | `markets-session-clock-header` | Header with NYSE session state and NY/LON/TOK clocks | open |  |
| P3 | `screener-synthetic-kpi-sparks` | KPI trend sparklines in screener and scan tiles | open |  |

## Crypto & prediction markets (16; done 3)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P1 | `crypto-pm-market-browser` | Prediction-market browser with search, sort, category filter and pagination | partial | POLY (+POLYD) — crypto-pm-market-browser, crypto-pm-market-cards-odds, crypto-pm-kalshi-exchange-switch, crypto-pm-related-comments-news: NOT STARTED. |
| P1 | `crypto-pm-market-detail-drawer` | Tabbed market detail panel | partial | POLY (+POLYD) — crypto-pm-market-detail-drawer: Related and Comments tabs not built; tab state not in the URL; the panel is inline, not a side drawer. |
| P1 | `crypto-pm-market-stats-ribbon` | Per-market statistics ribbon | done | POLY (+POLYD) |
| P1 | `crypto-pm-order-book-depth` | Prediction-market order-book depth ladder | partial | POLY (+POLYD) — crypto-pm-order-book-depth: no click-to-price, no live WebSocket updates, no shared DepthLadder. |
| P1 | `crypto-pm-price-history-chart` | Prediction-market price history chart | done | POLY (+POLYD) |
| P1 | `crypto-pm-trade-tape` | Live trades tape for prediction markets | partial | POLY (+POLYD) — crypto-pm-trade-tape: REST prints only, no WebSocket, no min-size filter, no pause-on-hover, no virtualisation. |
| P2 | `crypto-cc-onchain-token-holdings` | On-chain token holdings table with USD value and portfolio share | open |  |
| P2 | `crypto-cc-supply-history-chart` | Supply history chart: total, circulating and burned | open |  |
| P2 | `crypto-cc-wallet-activity-feed` | Wallet transaction activity with type filters | open |  |
| P2 | `crypto-pm-kalshi-exchange-switch` | Kalshi prediction-market support and exchange switch | open |  |
| P2 | `crypto-pm-leaderboard` | Top traders leaderboard | done | POLY (+POLYD) |
| P2 | `crypto-pm-open-orders-blotter` | Open orders blotter with cancel, amend and cancel-all | open |  |
| P2 | `crypto-pm-top-holders` | Top holders table per market | partial | POLY (+POLYD) — crypto-pm-top-holders: top-10 share and HHI still use only the 20 holders the endpoint returns (limit=20). Labelled as scoped, but not the full-market concentra |
| P2 | `crypto-pm-trade-ticket` | Prediction-market order ticket with preview | open |  |
| P3 | `crypto-cc-swap-quote-preview` | Token swap quote with route, price impact and slippage | open |  |
| P3 | `crypto-pm-related-comments-news` | Event comments, related markets and news link | open |  |

## Macro & government data (35; done 0)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P0 | `macro-dbnomics-chart-types` | Macro time-series chart with LINE / AREA / BAR / SCATTER switch | partial | ECST — macro-dbnomics-chart-types: ui/src/chart is unchanged; the macro chart is the viz kit TimeSeriesChart. No keyboard shortcut to cycle chart type. DBNO is not in  |
| P1 | `macro-akshare-china` | China macro series: CPI, PPI, GDP and PMI | open |  |
| P1 | `macro-bls-series` | BLS series by ID plus preset dashboards (labor overview, CPI, survey families) | open |  |
| P1 | `macro-chart-unit-scaling` | Automatic axis unit scaling (thousands, millions, billions, trillions, x1e exponent) | partial | ECST — macro-chart-unit-scaling: scaling comes from the kit formatCompact (K/M/B/T). ui/src/chart/scales.ts is unchanged. Units are named only in the subtitle, not as  |
| P1 | `macro-cot-historical-trend` | Historical net-position and open-interest trend chart | open |  |
| P1 | `macro-cot-report-table` | COT report table for Legacy, Disaggregated and Financial TFF | open |  |
| P1 | `macro-cot-sentiment-cards` | Commercial vs non-commercial sentiment cards with bias and open interest | open |  |
| P1 | `macro-dbnomics-browser` | DBnomics provider / dataset / series browser with multi-slot selection | open |  |
| P1 | `macro-ecb-sdmx-browser` | ECB Data Portal series browser (SDMX) with series selector | open |  |
| P1 | `macro-eurostat` | Eurostat GDP, unemployment, inflation and population by country | open |  |
| P1 | `macro-fred-catalog-search` | FRED series search and dataset browser beyond fixed presets | open |  |
| P1 | `macro-gov-ckan-explorer` | Open-government CKAN explorer: search datasets, orgs, resources | open |  |
| P1 | `macro-multi-series-compare` | Compare mode: several macro series on one chart | partial | ECST — macro-multi-series-compare: the kit tooltip shows the normalised value in index-100 mode. The header switch can show levels, but with three or more right-axis u |
| P1 | `macro-nber-recession-shading` | US business-cycle (recession) dates with last trough | partial | ECST — macro-nber-recession-shading: DBNO and WBDA overlays not applicable. Recession trough is not labelled; the response gives only period start and end dates. |
| P1 | `macro-sovereign-ratings` | Sovereign credit ratings by agency (S&P, Moody's, Fitch, DBRS) | open |  |
| P1 | `macro-sovereign-spreads-cds` | Sovereign 10Y yield table with spreads vs Germany, US, China and Japan, plus CDS | open |  |
| P1 | `macro-stat-cards-export-provenance` | Shared stat cards (LATEST, CHG vs PREV), sortable paged table, CSV and clipboard export, retrieval provenance | partial | ECST — macro-stat-cards-export-provenance: the tooltip does NOT show the source (the audit asks for observation date and source in the tooltip). Source and as-of are i |
| P1 | `macro-worldbank-explorer` | World Bank country and indicator explorer with year presets | open |  |
| P2 | `macro-akshare-endpoint-browser` | Generic AkShare endpoint browser with parameter inputs and a data table | open |  |
| P2 | `macro-bcb-brazil` | Banco Central do Brasil SGS series (Selic, IPCA and related) | open |  |
| P2 | `macro-bis-datasets` | BIS statistics datasets by country (credit, property prices and related) | open |  |
| P2 | `macro-census-acs` | US Census ACS 5-year, trade, population, housing and business-pattern datasets | open |  |
| P2 | `macro-country-guide` | Country guide combining indicators, policy rate and profile | open |  |
| P2 | `macro-eia-natural-gas` | EIA energy series including Henry Hub natural gas spot history | open |  |
| P2 | `macro-fed-h15-series` | Federal Reserve H.15 and central-bank series browser | open |  |
| P2 | `macro-forecast-implied-move` | Forecast yield and implied move (bp) per country and maturity | open |  |
| P2 | `macro-imf-datamapper` | IMF indicator explorer (DataMapper and IFS-style indicators) | open |  |
| P2 | `macro-oecd-sdmx` | OECD dataset, country and frequency selector | open |  |
| P2 | `macro-ons-uk` | UK ONS GDP, CPI and unemployment time series | open |  |
| P2 | `macro-specialty-intl-datasets` | Specialty international datasets: ILO labour, UNESCO education, OWID, WTO trade, WB health | open |  |
| P2 | `macro-statcan` | Statistics Canada GDP, CPI, labour force and housing vectors | open |  |
| P2 | `macro-trading-economics-yield-curve` | Trading Economics country data and yield curve by country | open |  |
| P2 | `macro-treasury-fiscal-data` | US Treasury prices, auctions, auction-type breakdown and Fiscal Data datasets | open |  |
| P2 | `macro-un-comtrade` | International trade flows by reporter, partner and commodity | partial | TRDF (new) — macro-un-comtrade: function code TRDF is used instead of the audit's proposed COMT code; integration naming is the orchestrator's call. |
| P3 | `macro-congress-bills` | US Congress bills table and bill-type summary | open |  |

## Geopolitics, maritime, relationships, trade (14; done 4)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P1 | `geo-event-table-filters` | Filterable, paged events table with country and city autocomplete | done | GEO (new) |
| P1 | `geo-maritime-vessel-map` | Live vessel map with fleet table, tracking and auto-refresh | open |  |
| P1 | `geo-relationship-graph` | Ticker relationship graph: holders, peers, officers, analysts, supply chain, events | done | RMAP (new) |
| P1 | `geo-trade-chord-diagram` | Trade-flow chord diagram centred on the reporter country | partial | TRDF (new) — geo-trade-chord-diagram: WITS indicators are not integrated; chord uses UN Comtrade only. |
| P1 | `geo-trade-partner-table` | Top-15 trade partner table with ordering, year navigation and CSV export | partial | TRDF (new) — geo-trade-partner-table: no Total/Imports/Exports/Balance order-by selector; sorting is by column header, and balance sorts signed rather than by magnitude. |
| P1 | `geo-world-conflict-map` | Interactive world map of conflict and news events | done | GEO (new) |
| P2 | `geo-event-stats-hotspots` | Event KPIs, top categories and country hotspot ranking | done | GEO (new) |
| P2 | `geo-hdx-humanitarian-datasets` | Humanitarian Data Exchange dataset browser | open |  |
| P2 | `geo-maritime-area-search` | Vessel search by drawn area or bounding box | open |  |
| P2 | `geo-maritime-imo-search` | Vessel lookup by IMO number, single and multi-IMO batch | open |  |
| P2 | `geo-maritime-ports-and-places` | Place geocoding and port catalog search with map pins | open |  |
| P2 | `geo-maritime-routes-and-voyage` | Route aggregation table and per-vessel voyage history | open |  |
| P2 | `geo-trade-policy-calculators` | Trade policy calculators: benefits and costs, restrictions, trading blocs, barrier removal | open |  |
| P2 | `geo-trade-policy-interventions-feed` | Global trade-policy interventions feed | open |  |

## Equity research, M&A, alternatives (39; done 9)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P1 | `research-altman-z` | Altman Z-score with sector-aware model choice | done | FA |
| P1 | `research-analysis-verdict-cards` | Rule-based verdict cards (growth, profitability, financial health, valuation, risk and sentiment) | open |  |
| P1 | `research-dupont-analysis` | DuPont ROE decomposition | done | FA |
| P1 | `research-fa-ratio-breadth` | Liquidity, leverage and return ratio set | done | FA |
| P1 | `research-fa-trend-charts` | Financial statement trend charts | done | FA |
| P1 | `research-form4-10b5-owned-after` | Form 4 trades with 10b5-1 flag, shares owned after, and 10b5-1 sales share | open |  |
| P1 | `research-ma-accretion-dilution` | Accretion or dilution, pro forma statements, sources and uses, and breakeven synergies | open |  |
| P1 | `research-ma-deal-scanner` | SEC deal scanner and deal database with median statistics | open |  |
| P1 | `research-ma-football-field` | Football-field valuation summary | open |  |
| P1 | `research-ma-lbo-model` | LBO model with tranches, debt schedule, cash sweep and returns | open |  |
| P1 | `research-overview-key-stats` | Overview key-stat panel | open |  |
| P1 | `research-peer-implied-price` | Implied price at peer-median multiples | open |  |
| P1 | `research-piotroski-fscore` | Piotroski F-score | done | FA |
| P1 | `research-reverse-dcf-implied-growth` | Reverse DCF: market-implied growth and terminal value share | open |  |
| P1 | `research-sentiment-composite` | Per-ticker sentiment composite and headline tone tally | open |  |
| P1 | `research-short-interest` | Short interest percent of float and days to cover | open |  |
| P1 | `research-technical-rating` | Aggregate technical rating with buy and sell tallies | open |  |
| P2 | `research-annuity-analysers` | Fixed, indexed, variable, inflation-indexed and stable-value annuity analysers | open |  |
| P2 | `research-beneish-mscore` | Beneish M-score earnings-manipulation test | done | FA |
| P2 | `research-dcf-growth-fade` | DCF growth fade toward terminal rate | open |  |
| P2 | `research-ev-multiples-fcf-yield` | EV/EBITDA, EV/Revenue, P/S and FCF yield panel | done | FA |
| P2 | `research-filings-periodic-list` | Annual, quarterly, proxy and registration filing list | open |  |
| P2 | `research-graham-number` | Graham number and price comparison | done | FA |
| P2 | `research-hedge-fund-fee-net` | Gross versus net-of-fees performance with fee drag | open |  |
| P2 | `research-ma-exchange-ratio-collar` | Exchange ratio, collars, ownership split, contribution analysis, CVR and earnout valuation | open |  |
| P2 | `research-ma-fairness-premium` | Offer premium analysis and fairness process scorecard | open |  |
| P2 | `research-ma-synergies` | Cost and revenue synergy build with ramp, integration cost and probability-adjusted NPV | open |  |
| P2 | `research-monte-carlo-regression` | Monte Carlo valuation and premium or multiple regression | open |  |
| P2 | `research-ownership-breakdown` | Insider versus institutional ownership breakdown | open |  |
| P2 | `research-private-capital-returns` | Private fund IRR, TVPI, DPI and RVPI from cash flows and NAV | open |  |
| P2 | `research-real-estate-analysis` | Direct property and REIT analysis: NOI, cap rate, DCF value and financing | open |  |
| P2 | `research-startup-valuation` | Startup valuation methods: VC method, Berkus, scorecard, First Chicago, risk-factor summation | open |  |
| P2 | `research-tips-ibond-real-yield` | TIPS and I-bond real-yield and inflation-scenario analyser | open |  |
| P3 | `research-commodity-basis` | Futures basis: contango or backwardation and annualised basis | open |  |
| P3 | `research-convertible-preferred` | Convertible bond conversion premium and bond floor; preferred current yield and call risk | open |  |
| P3 | `research-covered-call-analysis` | Covered-call strategy analysis: premium yield, breakeven and called-away return | open |  |
| P3 | `research-digital-asset-analysis` | Digital asset supply inflation and volume-to-market-cap analysis | open |  |
| P3 | `research-fa-csv-export` | Statement CSV export | done | FA |
| P3 | `research-sector-metrics` | Sector-specific valuation metrics | open |  |

## News (25; done 0)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P1 | `news-ai-article-analysis` | Per-article AI analysis panel | open |  |
| P1 | `news-breaking-banner-priority` | Pinned breaking/flash banner and priority labels | open |  |
| P1 | `news-correlation-signals` | Cross-story correlation signal detector | open |  |
| P1 | `news-geography-map` | News geography map and location counts | open |  |
| P1 | `news-holdings-in-news` | Holdings in the news | open |  |
| P1 | `news-keyword-monitors` | Keyword monitors with match counter and row stripe | open |  |
| P1 | `news-live-refresh-controls` | Live feed status, refresh interval selector and new-story count | open |  |
| P1 | `news-source-manager` | RSS source manager with add, edit, enable, test and probe | open |  |
| P1 | `news-trending-tickers` | Trending tickers board from news mentions | open |  |
| P1 | `news-volume-deviation` | Category volume spike detector | open |  |
| P1 | `news-wire-vs-cluster` | Wire vs clusters view with velocity and related headlines | open |  |
| P2 | `news-alert-notifications` | News alert notifications with per-type toggles | open |  |
| P2 | `news-article-actions` | Article reading pane actions | open |  |
| P2 | `news-bookmarks-reading-list` | Bookmarks section and bookmark action | open |  |
| P2 | `news-entity-panel` | Feed-level entity counts for organisations, people and countries | open |  |
| P2 | `news-feed-sentiment-share` | Feed-level bullish, neutral and bearish share bar | open |  |
| P2 | `news-in-article-translate` | In-article translation to English | open |  |
| P2 | `news-prediction-markets` | Prediction markets panel linked to headlines | open |  |
| P2 | `news-rtl-direction` | RTL and LTR reading direction toggle | open |  |
| P2 | `news-ticker-actions-menu` | Ticker quick actions and feed context menu | open |  |
| P2 | `news-ticker-strip` | Scrolling breaking-headline ticker strip | open |  |
| P3 | `news-headline-sentiment-scale` | Headline sentiment with neutral band and scale tooltip | open |  |
| P3 | `news-incremental-loading` | Near-bottom incremental loading of the feed | open |  |
| P3 | `news-nearby-infrastructure` | Nearby infrastructure around an article location | open |  |
| P3 | `news-sort-control` | Feed sort control | open |  |

## Quant lab & backtesting (41; done 12)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P0 | `quant-equity-drawdown-chart` | Equity curve with drawdown overlay | done | STRA / BTFW |
| P0 | `quant-multi-series-equity-overlay` | Multi-series equity comparison | done | PERF |
| P0 | `quant-purged-kfold-embargo` | Purged K-fold with embargo | done | STRA / BTFW |
| P0 | `quant-strategy-backtest-surface` | Run and inspect a strategy backtest from the editor | done | STRA / BTFW |
| P0 | `quant-walkforward-user-strategies` | Walk-forward validation of any strategy | done | STRA / BTFW |
| P1 | `quant-alpha-arena-llm-competition` | LLM agent trading competition (paper by default) | open |  |
| P1 | `quant-arena-leaderboard` | Per-agent leaderboard with defined metrics | open |  |
| P1 | `quant-arima-forecast` | ARIMA fit and forecast | open |  |
| P1 | `quant-benchmark-comparison` | Benchmark-relative statistics | done | STRA / BTFW |
| P1 | `quant-decomposition-anomaly` | STL seasonal decomposition and anomaly flags | open |  |
| P1 | `quant-drawdown-episodes` | Drawdown episode table with peak, trough and recovery | done | STRA / BTFW |
| P1 | `quant-evaluation-report-bundle` | Evaluation report bundle | open |  |
| P1 | `quant-factor-exposure-regression` | OLS factor regression with coefficient table | open |  |
| P1 | `quant-factor-ic-evaluation` | Information coefficient and ICIR | open |  |
| P1 | `quant-factor-quantile-returns` | Factor quantile returns and spread | open |  |
| P1 | `quant-forecast-model-zoo-scorecard` | Forecast model zoo and accuracy scorecard | open |  |
| P1 | `quant-hrp-cvar-optimizer` | HRP and CVaR-minimising portfolio construction | open |  |
| P1 | `quant-metrics-kpi-grid` | Full backtest KPI and tail-risk statistics | done | STRA / BTFW |
| P1 | `quant-monthly-returns-heatmap` | Monthly returns heatmap | done | STRA / BTFW |
| P1 | `quant-probabilistic-fan-chart` | Probabilistic forecast fan chart with quantile bands | open |  |
| P1 | `quant-random-signal-null-baseline` | Random-signal null baselines | done | STRA / BTFW |
| P1 | `quant-rolling-metrics-chart` | Rolling risk and return metrics | done | STRA / BTFW |
| P1 | `quant-trade-ledger-export` | Trade ledger with full CSV and JSON export | done | STRA / BTFW |
| P1 | `quant-var-monte-carlo` | Monte Carlo VaR beside parametric, historical and CVaR | open |  |
| P2 | `quant-approval-queue-kill-switch` | Approval queue and kill switch for agents | open |  |
| P2 | `quant-cfa-analyses-sampling` | CFA-style quant analyses and sample-size calculator | open |  |
| P2 | `quant-deep-agent-factor-mining` | LLM-driven factor mining and model optimisation | open |  |
| P2 | `quant-distribution-analysis` | Return distribution, normality and distribution fits | open |  |
| P2 | `quant-factor-expression-pipeline` | Factor expression engine and data processors | open |  |
| P2 | `quant-incremental-scheduled-retrain` | Incremental learning, drift and scheduled retraining | open |  |
| P2 | `quant-indicator-signal-sweeps` | Indicator signal modes and parameter sweeps | open |  |
| P2 | `quant-live-signals-universe` | Ranked universe signal table | open |  |
| P2 | `quant-ml-label-generators` | Label generators for ML strategies | open |  |
| P2 | `quant-ml-model-library-selection` | ML model library with selection, ensembles and tuning | open |  |
| P2 | `quant-script-runner-notebook` | Generic quant script runner | open |  |
| P2 | `quant-slippage-walk-book` | Pre-trade slippage from an order-book walk | open |  |
| P2 | `quant-statsmodels-tests` | Stationarity, autocorrelation and causality tests | open |  |
| P2 | `quant-stress-scenario-set` | Nine standard crisis and macro stress scenarios | open |  |
| P2 | `quant-topk-dropout-strategy` | TopK-Dropout rotation strategy | open |  |
| P3 | `quant-as-quotes-pin-toxicity` | Avellaneda-Stoikov quotes and PIN toxic-flow score | open |  |
| P3 | `quant-deep-and-rl-models` | Reinforcement learning agents and sequence models (optional) | open |  |

## AI chat, agents, MCP (30; done 0)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P1 | `ai-agent-studio-crud` | Create, edit, save, delete, import and export custom LLM agents with a test query | open |  |
| P1 | `ai-chat-multi-session` | Multi-session chat list with new, rename, delete and search | open |  |
| P1 | `ai-chat-streaming-answer` | Token-streamed LLM answers with Lite and Deep modes | open |  |
| P1 | `ai-conversational-llm-answer` | Free-form LLM answers grounded in tool results | open |  |
| P1 | `ai-destructive-tool-gate` | Destructive-tool gate and category exclusions for LLM tools | open |  |
| P1 | `ai-llm-multistep-tool-loop` | Multi-step LLM tool calling over terminal functions | open |  |
| P1 | `ai-llm-provider-model-config` | Choose active LLM provider and model; see which providers are configured | open |  |
| P1 | `ai-mcp-client-core` | MCP JSON-RPC client, schema validator, large-result store and job registry | open |  |
| P1 | `ai-mcp-server-export` | Expose showMe data functions to external MCP clients with honest data labels | open |  |
| P1 | `ai-mcp-server-registry` | MCP server registry with marketplace install, custom stdio and remote servers, start, stop, restart and logs | open |  |
| P1 | `ai-mcp-tool-enable-matrix` | Per-server tool enable matrix with bulk enable, disable and search | open |  |
| P1 | `ai-planner-editable-steps` | Generate, edit, reorder and execute a multi-step plan with per-step status and history | open |  |
| P1 | `ai-symbol-agent-live-default` | Evidence-based best-symbol ranking that runs real functions by default | open |  |
| P1 | `ai-tool-activity-trace` | Per-call tool activity log with outcome, duration and background status | open |  |
| P2 | `ai-agent-memory-store` | Editable archival memory entries with type, add, delete and clear | open |  |
| P2 | `ai-background-agent-tasks` | Background agent tasks with pause, resume, cancel, reply and detail view | open |  |
| P2 | `ai-chat-attach-file` | Attach a local file to a message | open |  |
| P2 | `ai-chat-export-markdown` | Export one or all conversations as Markdown or text; copy messages and code | open |  |
| P2 | `ai-guardrails-injection` | Agent guardrails, prompt-injection filter and compliance preset | open |  |
| P2 | `ai-plan-rationale-card` | Collapsible reasoning card streamed while the model reasons | open |  |
| P2 | `ai-scheduled-ai-queries` | Cron-style scheduled agent queries with run history | open |  |
| P2 | `ai-teams-multi-agent` | Agent teams with leader delegation or parallel merge | open |  |
| P2 | `ai-tool-catalog-browser` | Browsable tool catalog with filter, detail, usage and copy name | open |  |
| P2 | `ai-workflows-portfolio-templates` | Saved agent workflow templates with placeholders, run against a portfolio | open |  |
| P3 | `ai-chat-shortcuts-regenerate` | Regenerate last answer, clear, new chat, rename and delete shortcuts | open |  |
| P3 | `ai-data-monitors` | Data monitors that check a condition on an interval and notify | open |  |
| P3 | `ai-prompt-optimizer` | Optimize draft prompt with AI | open |  |
| P3 | `ai-voice-dictation` | Push-to-talk dictation into the message box | open |  |
| P3 | `ai-workbench-cli-runner` | Run local coding agents (Claude Code or Codex CLI) with budget and concurrency limits | open |  |
| P3 | `ai-workbench-transcript-history` | Run history table with filters and an expandable transcript with export | open |  |

## Notes, reports, sheets, notebooks, editors (39; done 0)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P1 | `tools-node-paper-live-gate` | PAPER / LIVE execution mode with per-run banner and typed LIVE confirmation | open |  |
| P1 | `tools-notebook-cells-runtime` | Notebook with code and Markdown cells, run cell, run all, clear outputs, move, duplicate and delete | open |  |
| P1 | `tools-notebook-kernel-timeout` | Python environment choice, per-cell time limit and interrupt | open |  |
| P1 | `tools-report-canvas-components` | Page canvas with a component palette (heading, text, table, chart, sparkline, stats, callout, code, quote, list, image, divider, page break) | open |  |
| P1 | `tools-report-live-market-blocks` | Live market-data blocks: Fetch Price, Refresh Data and fundamentals stats block | open |  |
| P1 | `tools-report-pdf-export` | Export report to paged PDF with running header, footer and page numbers | open |  |
| P1 | `tools-sheet-formula-engine` | Formula engine with about 70 Excel-style functions and live recalculation | open |  |
| P1 | `tools-sheet-grid-editing` | Editable spreadsheet grid with cell selection, formula bar, copy, cut, paste, paste values and row and column insert or delete | open |  |
| P1 | `tools-sheet-pane-bridge` | Send any data pane's table into a live sheet with as-of stamp | open |  |
| P1 | `tools-sheet-xlsx-csv-io` | Import and export of XLSX and CSV with a row cap notice | open |  |
| P2 | `tools-docs-browser` | In-app documentation browser with categories and topic pages | open |  |
| P2 | `tools-files-managed-table` | Managed files table with name, type, source, size and added columns | open |  |
| P2 | `tools-files-ops-rename-delete-open` | Rename, multi-select delete, open with default app, show in folder, save a copy | open |  |
| P2 | `tools-files-upload-saveas` | Upload files into storage and Save As with overwrite-failure handling | open |  |
| P2 | `tools-node-function-as-node` | Every data function usable as a workflow node | open |  |
| P2 | `tools-node-graph-canvas` | Visual node-graph canvas with ports, edges, minimap, drag-from-palette, copy, paste, duplicate and undo | open |  |
| P2 | `tools-node-import-export` | Workflow import and export as JSON, tolerant of unknown node types | open |  |
| P2 | `tools-node-run-states` | Per-node execution states, run from a node, stop, run log and continue on fail | open |  |
| P2 | `tools-notebook-ipynb` | Open and save Jupyter .ipynb notebooks | open |  |
| P2 | `tools-notebook-library` | Curated example notebook library with difficulty filter | open |  |
| P2 | `tools-notes-markdown-editor` | Notes editor with title, Markdown body, category, priority, sentiment, tags and tickers | open |  |
| P2 | `tools-report-html-export` | Self-contained HTML report export with embedded charts and images | open |  |
| P2 | `tools-report-templates` | Report template library: Corporate, Crypto, Fixed Income, Quant/Risk, Retail, Macro, Institutional, General | open |  |
| P2 | `tools-report-themes-save-open` | Report themes, save and open of report document files, recent reports list | open |  |
| P2 | `tools-sheet-finance-functions` | In-cell financial functions (NPV, IRR, XIRR, PMT, RATE, NPER) | open |  |
| P2 | `tools-sheet-multi-sheet` | Multiple sheets with add, rename and delete (last-sheet guard) | open |  |
| P3 | `tools-devtools-datahub-inspector` | Live table of data-hub topics with subscribers, publishes, last publish and refresh, errors and state | open |  |
| P3 | `tools-files-preview` | Text file preview with size cap, binary detection and empty-file state | open |  |
| P3 | `tools-files-storage-budget` | Storage used against a budget | open |  |
| P3 | `tools-node-deploy-draft` | Deploy dialog that saves a workflow as a draft or runs it once | open |  |
| P3 | `tools-node-palette-search` | Node palette with search and categories | open |  |
| P3 | `tools-node-templates` | Workflow templates across research, trading, risk and reporting (15 samples) | open |  |
| P3 | `tools-notebook-navigator` | Cell navigator sidebar | open |  |
| P3 | `tools-notes-export-markdown` | Export a note as a Markdown file into the File Manager | open |  |
| P3 | `tools-notes-llm-digest-weaker` | Sentiment-tagged notes and AI-assisted digests | open |  |
| P3 | `tools-notes-search-archive-favorites` | Notes list with search, category sidebar, favorites, archive and totals | open |  |
| P3 | `tools-notes-ticker-links` | Ticker mentions in notes that open linked analysis panes | open |  |
| P3 | `tools-report-undo-preview` | Undo and redo in the report canvas and Ctrl+P print preview | open |  |
| P3 | `tools-sheet-find-undo-stats` | Find text, undo and redo labelled by action, and a selection status bar (SUM, AVG, COUNT) | open |  |

## Settings, data sources, shell (23; done 1)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P1 | `shell.api-key-credentials` | Per-provider API key entry with masking and stored-key status | open |  |
| P1 | `shell.table-filter-columns` | Row filter and column visibility on live tables | open |  |
| P1 | `shell.world-map-widget` | Interactive world map widget with country shading and point markers | done | viz kit WorldMap — Natural Earth choropleth + clustered markers; mounted by GEO, NSIG, SOVR |
| P2 | `shell.asset-type-search` | Asset-type slash search: limit symbol search to stock, crypto, forex and others | open |  |
| P2 | `shell.connection-tester` | Per-connection test with TCP reachability and provider probe | open |  |
| P2 | `shell.connector-catalogue` | Data connector catalogue with about 100 connectors in 10 categories | open |  |
| P2 | `shell.connector-run-preview` | Run a connector with a command, preview the result and export CSV | open |  |
| P2 | `shell.data-mapping-wizard` | Five-step data mapping wizard from API response to schema | open |  |
| P2 | `shell.keybinding-editor` | Keybinding editor with key capture and collision check | open |  |
| P2 | `shell.llm-provider-config` | LLM provider configuration: base URL, model fetch, test, system prompt, temperature, max tokens | open |  |
| P2 | `shell.markdown-renderer` | CommonMark markdown rendering with a themed stylesheet for AI and briefing output | open |  |
| P2 | `shell.mcp-agent-connect` | MCP server for external AI agents with one-click client config and activity log | open |  |
| P2 | `shell.notification-center` | Notification bell with history panel, unread count and desktop notifications | open |  |
| P2 | `shell.notification-settings` | Notification type toggles and provider configuration | open |  |
| P2 | `shell.storage-cache-sql` | Storage manager: disk usage, cache by category with clear, read-only SQL console, log files | open |  |
| P2 | `shell.table-pagination` | Pagination bar with page size and offset and limit | open |  |
| P2 | `shell.workspace-layout-files` | Save, open and delete named layouts, plus shareable workspace files | open |  |
| P3 | `shell.connection-import-export` | Export and import connections with redacted secrets | open |  |
| P3 | `shell.general-prefs-currency` | General preferences: last-window-close behaviour, interface language, display currency | open |  |
| P3 | `shell.logging-settings-ui` | Logging settings: global level, per-tag overrides, output format, log folder | open |  |
| P3 | `shell.python-env-manager` | Python environment and package manager with per-package install and upgrade | open |  |
| P3 | `shell.table-row-actions` | Inline action buttons in a table column with enabled and danger styles | open |  |
| P3 | `shell.voice-io` | Voice input and spoken replies: STT and TTS engines, wake trigger, mic gain | open |  |

