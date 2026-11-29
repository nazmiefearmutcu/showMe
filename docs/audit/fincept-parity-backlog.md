# Fincept parity backlog

Generated from the verified screen-by-screen audit of Fincept Terminal
(`D:\fincept-ref\src`, 57 screens, 16 groups; every missing/weaker claim was
checked by an independent verifier that tried to refute it). Regenerate with
`python gen_backlog.py` after updating the status map.

**430 gaps** — done 156, partial 169, won't do 0, open 105. 141 audited features are already at parity or ahead in showMe.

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

## Trading & order flow (23; done 12)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P0 | `trading-crypto-depth-area-chart` | Cumulative bid/ask depth area chart | done | MICRO |
| P1 | `trading-alerts-background-monitor` | Background alert watches with cooldown, edge trigger, history and test fire | partial | wave 2: alerts — trading-alerts-background-monitor: AlertEngine is still NOT started by the app. Not wired into server.py lifespan, so ALRT still reports evaluator_status not_running, and tests/test_bughunt_s01.py asserts that value. Wir |
| P1 | `trading-algo-deploy-and-supervision` | Algo deployment to paper or live with loss and order caps | partial | wave 2: tradesafety — trading-algo-deploy-and-supervision: the account-level gate and daily loss latch exist in the funnel, but per-bot max_daily_loss and max_order_value in the bot spec and runner are NOT added (bots/record.py untouched) |
| P1 | `trading-approval-queue-semi-auto` | Semi-automatic order approval queue | done | wave 2: tradesafety — trading-approval-queue-semi-auto: bot/agent/workflow orders (origin field) are queued when queue_automated_orders is on; pending -> approving claim -> approved/failed; expiry window; reject needs a reason; approve re-che |
| P1 | `trading-basket-and-broadcast-orders` | Basket orders and multi-account broadcast execution | done | wave 2: paper — trading-basket-and-broadcast-orders: basket legs validated fully before any placement (all or nothing, errors listed per index); live legs require the account typed confirmation (same label rule as the order route); per- |
| P1 | `trading-crypto-imbalance-signal-history` | Order-book imbalance time series and signal log | done | MICRO |
| P1 | `trading-crypto-order-entry-margin` | Crypto order entry with leverage, margin mode, reduce-only and limit from book | done | wave 2: paper — trading-crypto-order-entry-margin (backend half): the order engine accepts leverage, margin_mode (cross/isolated), reduce_only, limit and stop prices and returns margin, liquidation price and fee in the order and positio |
| P1 | `trading-crypto-time-and-sales-tape` | Time and sales trade tape | done | MICRO |
| P1 | `trading-equity-market-depth` | Equity market depth with cumulative bars, spread band and imbalance footer | open |  |
| P1 | `trading-indicator-breadth` | Indicator set for rules and charts | partial | wave 2: alerts — trading-indicator-breadth (wiring part): the new breadth indicators are not exposed through TECH (chart/tech.py) or STRA rules, and the TECH 30+ description is not corrected. The existing engine/indicators modules (Super |
| P1 | `trading-kill-switch` | Kill switch: stop algos, reject queue, cancel orders, square off | done | wave 2: tradesafety — trading-kill-switch: POST /api/trading/kill-switch with typed KILL plus each account label; stops enabled bots, rejects pending queue items per account, cancels open orders, optional market flatten; per-account step repo |
| P1 | `trading-paper-trading-engine` | Persistent paper portfolios with margin, fills and mark-to-market | done | wave 2: paper — trading-paper-trading-engine: persistent named PAPER portfolios as JSON under <app_home>/state/paper; market fills at the live reference price with slippage_bps and fee_bps (both default 0 and shown on every view); limit |
| P1 | `trading-pre-trade-risk-gate` | Pre-trade risk limits and blocked symbols | done | wave 2: tradesafety — trading-pre-trade-risk-gate: backend gate inside the single order funnel (max order notional, max position notional per symbol, daily loss latch on local date, blocked symbols, allowed order types); limits stored in app  |
| P1 | `trading-strategy-builder-and-backtest` | Strategy builder with entry and exit rules and single-click backtest with metrics and equity curve | partial | wave 2: alerts — trading-strategy-builder-and-backtest: not started. STRA preview still uses synthetic random-walk prices (backend/showme/server_routes/strategies.py), the visual AND/OR rule builder is not built, and next-bar-open fills  |
| P2 | `trading-broker-adapter-breadth` | Broker adapter breadth, including Indian equity brokers | open |  |
| P2 | `trading-equity-order-entry-product-types` | Equity order entry with product types, lot size and margin preview | open |  |
| P2 | `trading-options-strategy-builder` | Multi-leg option strategies with execution as a basket | open |  |
| P2 | `trading-order-status-streaming` | Live order and fill updates from broker streams | open |  |
| P2 | `trading-paper-portfolio-replication` | Replicate a live portfolio into paper | done | wave 2: paper — trading-paper-portfolio-replication: replicate action copies source positions 1:1 at the live quote, tops up cash when the given starting cash is short (top-up reported), skips and lists symbols with no live quote instea |
| P2 | `trading-scanner-universe` | Rule-based scanner over a universe | partial | wave 2: alerts — trading-scanner-universe: not started. SCAN has no rule builder and no universe selection (ICX constituents or custom), and no saved scan as a watch. |
| P2 | `trading-smart-order-target-position` | Target-position smart order with per-symbol lock | done | wave 2: paper — trading-smart-order-target-position: target_preview computes the signed delta to a target quantity; target_submit reads the position fail-closed (a failed read returns position_unavailable and sends nothing), takes a per |
| P3 | `trading-order-latency-tracking` | Per-order latency stages and per-broker stats | done | wave 2: tradesafety — trading-order-latency-tracking: per-order stages received, risk_checked, sent, acknowledged; in-memory ring of 200 per broker; GET /api/trading/latency returns p50/p95 over a window labelled broker round-trip only |
| P3 | `trading-watchlists` | Named watchlists with live change and filter | partial | wave 2: watch — trading-watchlists: covered only through the WATCH store; the trading pane was not touched |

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

## Surfaces (35; done 15)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P0 | `surface-3d-renderer` | 3D surface renderer with drag-rotate and wheel-zoom | done | IVOL / OVDV |
| P0 | `surface-gc3d-yield-curve` | Yield curve surface (tenor by time) in 3D | done | GC3D / CRVF |
| P0 | `surface-line-multi-series` | Line view with multiple named curves, legend, axis titles and categorical x labels | partial | GC3D / CRVF — surface-line-multi-series: the kit's line hover shows the nearest point only, so the CRVF hover does not list every curve at the cursor. The CRVF table does lis |
| P0 | `surface-view-switcher` | 3D, TABLE and LINE view switch with capability-driven fallback | partial | IVOL / OVDV — surface-view-switcher: SurfaceView hides unsupported views instead of showing them disabled with a reason (kit behaviour, not changed) |
| P1 | `surface-bond-spread` | Bond spread surface (rating by maturity) | done | wave 2: surfmore — surface-bond-spread: ICE BofA OAS by rating x date (FRED BAML* series, keyless), converted to bp, labelled OAS not CDS, gaps for missing ratings |
| P1 | `surface-catalogue` | Surface catalogue grouped into 7 categories with accent colours and per-surface tier | done | wave 2: surfmore — surface-catalogue: SURF pane lists every surface by category (Volatility, Rates, Credit, Commodities, FX, Risk, Custom) with tier (LIVE/COMPUTED/REFERENCE/USER CSV/NO FEED), views, source and feed needed; computed surfac |
| P1 | `surface-commodity-forward-curve` | Commodity forward curve (contract month by settlement date) | done | wave 2: surfmore — surface-commodity-forward-curve: futures settlement by contract month x date from Yahoo symbols (root+month code+yy+exchange); missing months listed as gaps; contango/backwardation from front two contracts |
| P1 | `surface-csv-import` | CSV import for every surface with per-surface column schemas | partial | wave 2: surfmore — surface-csv-import: browser file input used (Tauri plugin-dialog not wired); generic x,y,z only, not the 35 per-surface loaders; backend returns a 20-row preview but the pane shows the grid rows in the Inspector Chart so |
| P1 | `surface-greeks` | Delta, gamma, vega and theta surfaces across strike and expiry | done | IVOL / OVDV |
| P1 | `surface-inflation-breakeven` | Inflation expectations surface (breakeven by tenor and time) | done | GC3D / CRVF |
| P1 | `surface-real-yield` | Real yield (TIPS) surface by maturity and time | done | GC3D / CRVF |
| P1 | `surface-var` | VaR surface (confidence by horizon) | partial | wave 2: surfmore — surface-var: Cornish-Fisher method and back-test exceedance count not implemented (historical and parametric only) |
| P1 | `surface-vol-surface-equity` | Equity implied vol surface (strike by expiry) | partial | IVOL / OVDV — surface-vol-surface-equity: no IV method selector (Brent, bisection, Newton); the provider IV is shown with a method note |
| P2 | `surface-beta` | Rolling beta surface (horizon by date) | partial | wave 2: surfmore — surface-beta: built as a new SURF surface; the existing BETA pane was not extended and its benchmark selector is not reused |
| P2 | `surface-commodity-vol` | Commodity realised volatility surface | partial | wave 2: surfmore — surface-commodity-vol: one root at a time (root selector) across windows, not a root x window grid across all roots |
| P2 | `surface-control-panel` | Control panel: symbol with spot readout, dataset picker, lookback presets (1D, 5D, 1M, 3M, 1Y), start and end dates, strike window, DTE range, IV method | partial | IVOL / OVDV — surface-control-panel: lookback presets and date range not implemented (no historical chain); basket input not implemented |
| P2 | `surface-crack-spread` | Crack and crush spread curve | done | wave 2: surfmore — surface-crack-spread: 3-2-1 refining crack and soybean board crush from continuous futures, date joined on all legs, with 21D average and roll caveat stated |
| P2 | `surface-csv-export` | CSV export of the displayed surface | done | GC3D / CRVF |
| P2 | `surface-data-inspector` | Data inspector: raw tables by tab, lineage block, status log and raw response modal | partial | wave 2: surfmore — surface-data-inspector: inspector lives inside SURF only (not a shared drawer across the surface panes); no separate VIEW RAW modal; log shows fetch results, not a status/error history |
| P2 | `surface-drawdown` | Rolling drawdown surface across windows | done | wave 2: surfmore — surface-drawdown: rolling worst drawdown by window x date on adjusted closes, worst per window reported |
| P2 | `surface-forward-rate` | Forward rate surface (start tenor by forward period) | done | GC3D / CRVF |
| P2 | `surface-fx-forward-points` | FX forward points surface (pair by tenor) | partial | wave 2: surfmore — surface-fx-forward-points: tenor is 3M only (FRED has no keyless 1M/6M/1Y rates in this build), so the grid is pair x date rather than pair x tenor; non-USD rates are monthly, asof-joined within 45 days |
| P2 | `surface-implied-dividend` | Implied dividend yield surface from put-call parity | done | IVOL / OVDV |
| P2 | `surface-liquidity` | Liquidity heatmap (open interest and volume across strike by expiry) | done | IVOL / OVDV |
| P2 | `surface-metrics-strip` | Metrics strip for the displayed surface (count, min, max, mean, median, std, skew, kurtosis) | partial | GC3D / CRVF — surface-metrics-strip: the metrics strip is in GC3D only, not on the shared SurfaceView (ui/src/viz off-limits), so IVOL, OVDV and CRVF do not get it. |
| P2 | `surface-monetary-policy-path` | Monetary policy path by contract month (US, from fed funds and SOFR futures) | partial | wave 2: surfmore — surface-monetary-policy-path: ZQ and SR1 only (SR3 omitted); coverage depends on Yahoo contract symbols, and the view is contract x date, not a single curve |
| P2 | `surface-pca` | PCA of basket returns (variance explained and loadings) | partial | wave 2: surfmore — surface-pca: scree and loadings rendered inside SURF only; the PCAS pane in PortfolioAnalytics was not changed |
| P2 | `surface-skew` | Equity IV skew surface (delta bucket by tenor) | done | IVOL / OVDV |
| P2 | `surface-stress-pnl` | Stress test PnL by scenario | partial | wave 2: surfmore — surface-stress-pnl: no per-factor shock-vector editor; scenarios are benchmark moves plus one custom shock; STRS pane untouched |
| P3 | `surface-cds-spread` | CDS spread surface (entity by tenor) | open |  |
| P3 | `surface-credit-transition-recovery` | Credit transition matrix and recovery rate surface | open |  |
| P3 | `surface-local-vol` | Dupire local volatility surface | open |  |
| P3 | `surface-ois-basis` | OIS basis surface (tenor by time) | open |  |
| P3 | `surface-swaption-capfloor` | Swaption and cap/floor volatility surfaces | open |  |
| P3 | `surface-xccy-basis` | Cross-currency basis surface | open |  |

## Portfolio (27; done 12)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P0 | `portfolio-nav-twr-benchmark-chart` | Portfolio NAV / TWR chart with benchmark overlay and cost-basis line | done | PNAV (new) |
| P1 | `portfolio-backtest-current-vs-optimal` | Buy-and-hold backtest of current vs optimal weight sets | done | wave 2: factor — portfolio-backtest-current-vs-optimal: buy-and-hold (no rebalancing) equity curves for current weights and each optimal weight set, CAGR, vol, Sharpe, max drawdown, one-off entry turnover; current defaults to equal weigh |
| P1 | `portfolio-benchmark-comparison-table` | Portfolio vs benchmark period return and excess return table | done | PNAV (new) |
| P1 | `portfolio-drawdown-curve-periods` | Underwater drawdown curve and worst-N drawdown periods table | done | PNAV (new) |
| P1 | `portfolio-holdings-tile-heatmap` | Holdings tile heatmap by weight, day change or unrealized P&L | partial | wave 2: portops — portfolio-holdings-tile-heatmap: tiles are keyed by symbol, so one symbol held in several accounts gives duplicate ids. |
| P1 | `portfolio-manual-ledger-entry` | Manual buy, sell and close ledger entry with edit and delete | partial | wave 2: portops — portfolio-manual-ledger-entry: NOT built. Needs a ledger write path shared with TXNS/LOTS and edit/delete; not started. |
| P1 | `portfolio-monthly-returns-heatmap` | Monthly returns calendar heatmap (year x month) | done | PNAV (new) |
| P1 | `portfolio-optimizer-methods` | Optimizer method and estimator breadth (HRP, inverse-vol, max-diversification, shrinkage) | partial | wave 2: factor — portfolio-optimizer-methods: min tracking error, market-neutral, EMA/CAPM/James-Stein expected-return estimators and semicovariance are NOT implemented. Existing PORT_OPT frontier uses an ad-hoc SVG (pre-existing, not re |
| P1 | `portfolio-relative-risk-metrics` | Alpha, beta, R-squared, tracking error, information ratio, up and down capture | done | PNAV (new) |
| P1 | `portfolio-return-distribution-histogram` | Daily return distribution histogram with VaR, CVaR and moments | done | PNAV (new) |
| P1 | `portfolio-risk-kpi-ribbon` | KPI ribbon: value, unrealized P&L, today, and risk chip grid | partial | wave 2: portops — portfolio-risk-kpi-ribbon: NOT built. Sharpe, beta, max drawdown, 30-day vol and 1-day VaR chips need backend metrics on the PORT payload; no backend change made in this package. |
| P1 | `portfolio-rolling-metrics` | Rolling volatility, Sharpe, beta and correlation series | done | PNAV (new) |
| P1 | `portfolio-sector-concentration` | Sector donut, HHI and top-3 concentration with performer cards | partial | wave 2: portops — portfolio-sector-concentration: HHI/effective-N is sector-level from the kit footer; the audit asked for holdings-level HHI plus a separate effective-N badge. Not added. |
| P2 | `portfolio-custom-index-builder` | Custom index builder with ten weighting methods | open |  |
| P2 | `portfolio-discrete-allocation` | Whole-share allocation from weights with leftover cash | done | wave 2: factor — portfolio-discrete-allocation: whole-share allocation of a chosen weight set with capital, leftover cash, per-symbol rounding error, missing-price symbols listed; latest yfinance close as price source |
| P2 | `portfolio-dividend-income` | Dividend recording and portfolio dividend income | partial | wave 2: portops — portfolio-dividend-income: NOT built. Needs the dividend ledger record and income aggregation in the backend. |
| P2 | `portfolio-ffn-analytics-hub` | Multi-tab analytics hub: overview, benchmark, optimization, rebased, drawdowns, rolling | open |  |
| P2 | `portfolio-goal-planning` | Retirement and goal-based financial planning | open |  |
| P2 | `portfolio-macro-factor-sensitivity` | Macro indicator table and portfolio sensitivity to economic series | partial | wave 2: portops — portfolio-macro-factor-sensitivity: NOT built. FRED regression not started. |
| P2 | `portfolio-monte-carlo` | 1000-path Monte Carlo fan chart with probability of loss | done | PNAV (new) |
| P2 | `portfolio-multi-portfolio-import-export` | Named portfolios with JSON/CSV import, export and demo template | partial | wave 2: portops — portfolio-multi-portfolio-import-export: NOT built. Named portfolio CRUD and dry-run import are not started. |
| P2 | `portfolio-positions-blotter` | Sortable positions blotter with filter, sector filter and CSV export | partial | wave 2: portops — portfolio-positions-blotter: open-in-screen context menu (CHART/PERF/BETA) not built. |
| P2 | `portfolio-ratio-and-daily-stats` | Portfolio ratio table with win/loss and best/worst day stats | done | PNAV (new) |
| P2 | `portfolio-row-sparkline` | Per-holding mini price sparkline in the blotter | partial | wave 2: portops — portfolio-row-sparkline: NOT built. Needs a cached 1-year yfinance close series per holding in the backend. |
| P2 | `portfolio-tax-report` | Annual realized gain and loss tax report | partial | wave 2: portops — portfolio-tax-report: NOT built. tax_lots.realized_summary exists in the backend but no UI pane surfaces it yet. |
| P3 | `portfolio-correlation-matrix` | Holdings correlation matrix with weighted-average and extreme-pair summary | done | PNAV (new) |
| P3 | `portfolio-pme-report` | Public market equivalent (PME) report vs an index | open |  |

## Dashboard & launchpad (25; done 6)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P1 | `dash-action-center-approval-queue` | Approval queue for orders raised by AI, workflows or baskets | done | wave 2: tradesafety — dash-kill-switch, dash-action-center-approval-queue, dash-working-orders-cancel, quant-approval-queue-kill-switch: backend endpoints exist (kill-switch, queue list/approve/reject, broker orders cancel already present); U |
| P1 | `dash-free-grid-canvas` | Free-form 12-column widget grid with drag, resize and compaction | partial | wave 2: dashboard — dash-free-grid-canvas: grid engine and UI done; not yet a replacement for the classic home layout (grid is opt-in under a disclosure). Pointer drag/resize is implemented but only keyboard paths are unit-tested (jsdom has |
| P1 | `dash-kill-switch` | Cancel all open orders and square off all positions on live accounts | done | wave 2: tradesafety — dash-kill-switch, dash-action-center-approval-queue, dash-working-orders-cancel, quant-approval-queue-kill-switch: backend endpoints exist (kill-switch, queue list/approve/reject, broker orders cancel already present); U |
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
| P2 | `dash-working-orders-cancel` | Working orders list with inline cancel on the tile | done | wave 2: tradesafety — dash-kill-switch, dash-action-center-approval-queue, dash-working-orders-cancel, quant-approval-queue-kill-switch: backend endpoints exist (kill-switch, queue list/approve/reject, broker orders cancel already present); U |
| P3 | `dash-notes-recent-files` | Recent or favourite notes tile and recent-files tile | open |  |
| P3 | `dash-onboarding-tour` | Six-step guided tour of the command bar, colour links, tear-off windows and shortcuts | open |  |
| P3 | `dash-status-clock-health` | Clock UTC/local toggle, LIVE/OFFLINE, per-feed lamps, API latency, memory | open |  |
| P3 | `dash-video-streams` | Inline video player for HLS, MP4 and YouTube streams | open |  |
| P3 | `dash-web-scraper-tile` | Generic table scraper for HTML tables, JSON, CSV, TSV and RSS/Atom | open |  |
| P3 | `dash-world-map-events` | Vessel position summary and world event geography | open |  |

## Markets, watchlists, screener (23; done 8)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P1 | `markets-custom-panel-board` | User-built multi-panel market board (3-column splitter) | partial | wave 2: watch — markets-custom-panel-board: NOT STARTED (no board view or 3-column panel layout) |
| P1 | `markets-table-sort-column-visibility` | Sortable table with persisted column visibility, order and widths | partial | wave 2: watch — markets-table-sort-column-visibility: column chooser and sort are WATCH-local; no generic DataGrid column chooser |
| P1 | `markets-watchlist-multi-lists` | Multiple named watchlists with sidebar | done | wave 2: watch — markets-watchlist-multi-lists: named watchlists with sidebar (create, rename, delete with second-click confirm, switch, reorder); v1 {rows} data migrates to a default list; single-list API kept |
| P1 | `markets-watchlist-quote-columns` | Full quote columns: name, open, high, low, bid, ask | partial | wave 2: watch — markets-watchlist-quote-columns: no new quote columns added (name, open, high, low, bid, ask, 52w range still missing); column widths and column order are not persisted |
| P1 | `screener-criteria-builder` | Visual screen builder: universe pickers, criteria rows and sort | partial | wave 2: screener — screener-criteria-builder: exchange and region pickers not added. The EQS backend has no exchange or region field and the universe resolver only knows SP500 and free ticker lists. Sector is a criterion row, and the sort  |
| P1 | `screener-csv-export-provenance` | CSV export of filtered rows with provenance header | partial | wave 2: screener — screener-csv-export-provenance: the sidecar run id is generated in the browser (eqs-<base36 time>). The backend returns no result id, and adding one needs a change to eqs.py, which is out of scope here. |
| P1 | `screener-results-to-watchlist` | Multi-select results to watchlist, copy and backtest | partial | wave 2: screener — screener-results-to-watchlist: the watchlist is a single list (no multi-list store yet), so there is no list picker. Copy symbols works. Open in backtest opens only the first selected symbol at /symbol/<SYM>/BTFW, becaus |
| P1 | `screener-saved-user-screens` | User-saved screens with save, replace, run and delete | done | wave 2: screener — screener-saved-user-screens |
| P2 | `asia-cn-hk-realtime-board` | China A-share and HK realtime board with bare-code symbol normalization | open |  |
| P2 | `asia-cn-holders-financials-news` | CN holders, financial statements and hot-news ranking | open |  |
| P2 | `asia-endpoint-explorer` | Asia endpoint explorer: 8 categories, searchable endpoints, execute, table or JSON view | open |  |
| P2 | `asia-industry-concept-boards` | Industry and concept board ranking for CN stocks | open |  |
| P2 | `asia-northbound-margin-fund-flow` | Northbound / HSGT flow, margin financing and fund flow for CN stocks | open |  |
| P2 | `markets-panel-row-actions` | Row context menu with open-in and backtest actions | partial | wave 2: watch — markets-panel-row-actions: NOT STARTED (no context menu, copy, open-in or backtest handoff) |
| P2 | `markets-refresh-controls` | Refresh controls: interval selector, auto toggle, hotkeys, status badge | done | wave 2: watch — markets-refresh-controls (WATCH only): refresh interval select 5s-5min persisted, Auto/Paused toggle that stops polling, footer and subtitle state; no manual refresh button |
| P2 | `markets-regional-equity-baskets` | Regional equity basket panels (India, China ADRs, US megacaps and others) | open |  |
| P2 | `markets-scan-consensus` | Multi-market consensus scanner with add-to-watch | done | wave 2: screener — markets-scan-consensus (add-to-watch control added to SCAN rows; consensus kept) |
| P2 | `markets-watchlist-add-typeahead` | Symbol add with debounced name and ticker search | done | wave 2: watch — markets-watchlist-add-typeahead: keyboard-navigable symbol suggestions in WATCH from the existing local catalog (symbol-suggest.ts), labelled as local catalog |
| P2 | `markets-watchlist-csv-io` | Watchlist CSV import and export | done | wave 2: watch — markets-watchlist-csv-io: CSV import (header/comment/delimiter handling; reports added, duplicate and invalid tickers) and export with provenance header |
| P2 | `screener-paging-totals` | Paged results with totals and freshness line | partial | wave 2: screener — screener-paging-totals: paging is client-side over the rows the backend returned (bounded by the existing row limit, max 200). No backend offset, and the freshness line shows the client receive time (UTC), not provider a |
| P2 | `screener-results-filter-search` | Instant filter of result rows by symbol, name or sector | done | wave 2: screener — screener-results-filter-search |
| P3 | `markets-session-clock-header` | Header with NYSE session state and NY/LON/TOK clocks | partial | wave 2: watch — markets-session-clock-header: NOT STARTED (statusbar NY/LON/TOK clocks not added; NYSE state already in lib/market-state) |
| P3 | `screener-synthetic-kpi-sparks` | KPI trend sparklines in screener and scan tiles | done | wave 2: screener — screener-synthetic-kpi-sparks (procedural sparks removed from EQS and SCAN; no replacement series added) |

## Crypto & prediction markets (16; done 3)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P1 | `crypto-pm-market-browser` | Prediction-market browser with search, sort, category filter and pagination | partial | POLY (+POLYD) — crypto-pm-market-browser, crypto-pm-market-cards-odds, crypto-pm-kalshi-exchange-switch, crypto-pm-related-comments-news: NOT STARTED. |
| P1 | `crypto-pm-market-detail-drawer` | Tabbed market detail panel | partial | POLY (+POLYD) — crypto-pm-market-detail-drawer: Related and Comments tabs not built; tab state not in the URL; the panel is inline, not a side drawer. |
| P1 | `crypto-pm-market-stats-ribbon` | Per-market statistics ribbon | done | POLY (+POLYD) |
| P1 | `crypto-pm-order-book-depth` | Prediction-market order-book depth ladder | partial | POLY (+POLYD) — crypto-pm-order-book-depth: no click-to-price, no live WebSocket updates, no shared DepthLadder. |
| P1 | `crypto-pm-price-history-chart` | Prediction-market price history chart | done | POLY (+POLYD) |
| P1 | `crypto-pm-trade-tape` | Live trades tape for prediction markets | partial | POLY (+POLYD) — crypto-pm-trade-tape: REST prints only, no WebSocket, no min-size filter, no pause-on-hover, no virtualisation. |
| P2 | `crypto-cc-onchain-token-holdings` | On-chain token holdings table with USD value and portfolio share | partial | wave 2: crypto2 — crypto-cc-onchain-token-holdings: Blockscout token exchange_rate is used as the USD price for EVM tokens; Solana SPL prices come from keyless CoinGecko simple/token_price, so many long-tail mints stay unpriced by design. |
| P2 | `crypto-cc-supply-history-chart` | Supply history chart: total, circulating and burned | partial | wave 2: crypto2 — crypto-cc-supply-history-chart: burned supply has no free verifiable source wired, so it is always null and shown as a gap. SUPH pane is not yet reachable from a crypto pane until the orchestrator adds registry and catal |
| P2 | `crypto-cc-wallet-activity-feed` | Wallet transaction activity with type filters | partial | wave 2: crypto2 — crypto-cc-wallet-activity-feed: Blockscout base host (base.blockscout.com) not verified live. Solana classification covers only the newest 10 signatures; older rows are classified=false and listed as OTHER. No server-sid |
| P2 | `crypto-pm-kalshi-exchange-switch` | Kalshi prediction-market support and exchange switch | partial | wave 2: crypto2 — crypto-pm-kalshi-exchange-switch: keyless access to api.elections.kalshi.com/trade-api/v2/markets and the *_dollars field names were written from the public API shape but NOT verified against the live API (no network in  |
| P2 | `crypto-pm-leaderboard` | Top traders leaderboard | done | POLY (+POLYD) |
| P2 | `crypto-pm-open-orders-blotter` | Open orders blotter with cancel, amend and cancel-all | open |  |
| P2 | `crypto-pm-top-holders` | Top holders table per market | partial | POLY (+POLYD) — crypto-pm-top-holders: top-10 share and HHI still use only the 20 holders the endpoint returns (limit=20). Labelled as scoped, but not the full-market concentra |
| P2 | `crypto-pm-trade-ticket` | Prediction-market order ticket with preview | open |  |
| P3 | `crypto-cc-swap-quote-preview` | Token swap quote with route, price impact and slippage | partial | wave 2: crypto2 — crypto-cc-swap-quote-preview: Solana only (Jupiter lite-api quote, keyless). EVM aggregator quotes are not included because the common providers require a key. Endpoint keyless access and priceImpactPct units were not ve |
| P3 | `crypto-pm-related-comments-news` | Event comments, related markets and news link | partial | wave 2: crypto2 — crypto-pm-related-comments-news: Gamma market 'events' array, event 'markets' and comment fields (body, profile.pseudonym, reactionCount) are assumed from the public Gamma shape and not verified live. The NEWS button cal |

## Macro & government data (35; done 7)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P0 | `macro-dbnomics-chart-types` | Macro time-series chart with LINE / AREA / BAR / SCATTER switch | partial | ECST — macro-dbnomics-chart-types: ui/src/chart is unchanged; the macro chart is the viz kit TimeSeriesChart. No keyboard shortcut to cycle chart type. DBNO is not in  |
| P1 | `macro-akshare-china` | China macro series: CPI, PPI, GDP and PMI | open |  |
| P1 | `macro-bls-series` | BLS series by ID plus preset dashboards (labor overview, CPI, survey families) | open |  |
| P1 | `macro-chart-unit-scaling` | Automatic axis unit scaling (thousands, millions, billions, trillions, x1e exponent) | partial | ECST — macro-chart-unit-scaling: scaling comes from the kit formatCompact (K/M/B/T). ui/src/chart/scales.ts is unchanged. Units are named only in the subtitle, not as  |
| P1 | `macro-cot-historical-trend` | Historical net-position and open-interest trend chart | done | wave 2: cot — macro-cot-historical-trend: net-position lines on a zero-centred left axis, open interest as bars on a right axis, shaded extreme-percentile bands (>=80 or <=20), zero-line flip markers, report-date tooltips via TimeSeri |
| P1 | `macro-cot-report-table` | COT report table for Legacy, Disaggregated and Financial TFF | done | wave 2: cot — macro-cot-report-table: weekly report table for Legacy, Disaggregated and TFF (futures-only Socrata datasets 6dca-aqww, 72hh-3qpy, gpe5-46if) with long, short, net, spread, open interest and week-on-week changes; missing |
| P1 | `macro-cot-sentiment-cards` | Commercial vs non-commercial sentiment cards with bias and open interest | done | wave 2: cot — macro-cot-sentiment-cards: commercial and speculative net cards with trailing three-year percentile (share of weeks at or below current net), contrarian/trend bias labels, sample size, open-interest card, and a 52-week p |
| P1 | `macro-dbnomics-browser` | DBnomics provider / dataset / series browser with multi-slot selection | open |  |
| P1 | `macro-ecb-sdmx-browser` | ECB Data Portal series browser (SDMX) with series selector | open |  |
| P1 | `macro-eurostat` | Eurostat GDP, unemployment, inflation and population by country | open |  |
| P1 | `macro-fred-catalog-search` | FRED series search and dataset browser beyond fixed presets | open |  |
| P1 | `macro-gov-ckan-explorer` | Open-government CKAN explorer: search datasets, orgs, resources | done | wave 2: govdata — macro-gov-ckan-explorer (GOV Catalogues: CKAN search for data.gov, data.gov.uk, open.canada.ca, HDX and a custom https base; publishers; resource table; CSV/JSON preview capped at 2 MB and 200 rows) |
| P1 | `macro-multi-series-compare` | Compare mode: several macro series on one chart | partial | ECST — macro-multi-series-compare: the kit tooltip shows the normalised value in index-100 mode. The header switch can show levels, but with three or more right-axis u |
| P1 | `macro-nber-recession-shading` | US business-cycle (recession) dates with last trough | partial | ECST — macro-nber-recession-shading: DBNO and WBDA overlays not applicable. Recession trough is not labelled; the response gives only period start and end dates. |
| P1 | `macro-sovereign-ratings` | Sovereign credit ratings by agency (S&P, Moody's, Fitch, DBRS) | done | wave 2: govdata — macro-sovereign-ratings (SOVR ratings from the Wikipedia sovereign ratings wikitext with page revision id; ungraded cells null; explicit reason and SRSK pointer when ratings are not available) |
| P1 | `macro-sovereign-spreads-cds` | Sovereign 10Y yield table with spreads vs Germany, US, China and Japan, plus CDS | done | wave 2: govdata — macro-sovereign-spreads-cds (SOVR, a new function rather than an SRSK tab: 10Y yields from keyless OECD series via FRED, spreads in bp vs DEU/USA/JPN/CHN, null when observations are more than 62 days apart; CDS reported  |
| P1 | `macro-stat-cards-export-provenance` | Shared stat cards (LATEST, CHG vs PREV), sortable paged table, CSV and clipboard export, retrieval provenance | partial | ECST — macro-stat-cards-export-provenance: the tooltip does NOT show the source (the audit asks for observation date and source in the tooltip). Source and as-of are i |
| P1 | `macro-worldbank-explorer` | World Bank country and indicator explorer with year presets | open |  |
| P2 | `macro-akshare-endpoint-browser` | Generic AkShare endpoint browser with parameter inputs and a data table | open |  |
| P2 | `macro-bcb-brazil` | Banco Central do Brasil SGS series (Selic, IPCA and related) | open |  |
| P2 | `macro-bis-datasets` | BIS statistics datasets by country (credit, property prices and related) | open |  |
| P2 | `macro-census-acs` | US Census ACS 5-year, trade, population, housing and business-pattern datasets | partial | wave 2: govdata — macro-census-acs: GOV Census has three ACS 5-year state variables (population, median household income, housing units) with vintage selector and labels from the variables endpoint. Not done: business-patterns (NAICS) pre |
| P2 | `macro-country-guide` | Country guide combining indicators, policy rate and profile | partial | wave 2: govdata — macro-country-guide: not started (per-country source router for StatCan/ONS/BCB/AkShare and COUN changes are outside this package). |
| P2 | `macro-eia-natural-gas` | EIA energy series including Henry Hub natural gas spot history | open |  |
| P2 | `macro-fed-h15-series` | Federal Reserve H.15 and central-bank series browser | open |  |
| P2 | `macro-forecast-implied-move` | Forecast yield and implied move (bp) per country and maturity | open |  |
| P2 | `macro-imf-datamapper` | IMF indicator explorer (DataMapper and IFS-style indicators) | open |  |
| P2 | `macro-oecd-sdmx` | OECD dataset, country and frequency selector | open |  |
| P2 | `macro-ons-uk` | UK ONS GDP, CPI and unemployment time series | open |  |
| P2 | `macro-specialty-intl-datasets` | Specialty international datasets: ILO labour, UNESCO education, OWID, WTO trade, WB health | open |  |
| P2 | `macro-statcan` | Statistics Canada GDP, CPI, labour force and housing vectors | open |  |
| P2 | `macro-trading-economics-yield-curve` | Trading Economics country data and yield curve by country | open |  |
| P2 | `macro-treasury-fiscal-data` | US Treasury prices, auctions, auction-type breakdown and Fiscal Data datasets | partial | wave 2: govdata — macro-treasury-fiscal-data: GOV Treasury has Average interest rates and Debt to the Penny (keyless Fiscal Data) with chart and table. Not done: a daily par-yield Prices table from ustreasury yield_curve(), a TAUC Results |
| P2 | `macro-un-comtrade` | International trade flows by reporter, partner and commodity | partial | TRDF (new) — macro-un-comtrade: function code TRDF is used instead of the audit's proposed COMT code; integration naming is the orchestrator's call. |
| P3 | `macro-congress-bills` | US Congress bills table and bill-type summary | done | wave 2: govdata — macro-congress-bills (GOV Congress: bill table and type summary; needs_key state without CONGRESS_API_KEY, no invented rows) |

## Geopolitics, maritime, relationships, trade (14; done 4)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P1 | `geo-event-table-filters` | Filterable, paged events table with country and city autocomplete | done | GEO (new) |
| P1 | `geo-maritime-vessel-map` | Live vessel map with fleet table, tracking and auto-refresh | partial | wave 2: maritime — geo-maritime-vessel-map: no drawn rectangle or circle on a map; no vessel detail card beyond the selected-vessel line; live cadence depends on the orchestrator's live policy entry (live_seconds 60); AISStream subscriptio |
| P1 | `geo-relationship-graph` | Ticker relationship graph: holders, peers, officers, analysts, supply chain, events | done | RMAP (new) |
| P1 | `geo-trade-chord-diagram` | Trade-flow chord diagram centred on the reporter country | partial | TRDF (new) — geo-trade-chord-diagram: WITS indicators are not integrated; chord uses UN Comtrade only. |
| P1 | `geo-trade-partner-table` | Top-15 trade partner table with ordering, year navigation and CSV export | partial | TRDF (new) — geo-trade-partner-table: no Total/Imports/Exports/Balance order-by selector; sorting is by column header, and balance sorts signed rather than by magnitude. |
| P1 | `geo-world-conflict-map` | Interactive world map of conflict and news events | done | GEO (new) |
| P2 | `geo-event-stats-hotspots` | Event KPIs, top categories and country hotspot ranking | done | GEO (new) |
| P2 | `geo-hdx-humanitarian-datasets` | Humanitarian Data Exchange dataset browser | partial | wave 2: govdata — geo-hdx-humanitarian-datasets: HDX is reachable as a CKAN portal preset (search, resources, preview). Not done: conflict/humanitarian tag filters, location and topic combos, dedicated HDX columns. |
| P2 | `geo-maritime-area-search` | Vessel search by drawn area or bounding box | partial | wave 2: maritime — geo-maritime-area-search: circle drawing and map-drag rectangle not implemented; bbox entered as numbers |
| P2 | `geo-maritime-imo-search` | Vessel lookup by IMO number, single and multi-IMO batch | partial | wave 2: maritime — geo-maritime-imo-search: static data is cached only after a fleet snapshot has seen the vessel; a cold cache answers not_found rather than querying AIS live |
| P2 | `geo-maritime-ports-and-places` | Place geocoding and port catalog search with map pins | partial | wave 2: maritime — geo-maritime-ports-and-places: no bundled UN/LOCODE list (licence not checked in this pass); places are Nominatim geocodes; no port pins feed route progress |
| P2 | `geo-maritime-routes-and-voyage` | Route aggregation table and per-vessel voyage history | partial | wave 2: maritime — geo-maritime-routes-and-voyage: no origin port in the feed so route progress is always null; voyage history starts at the first locally recorded fix; no archived AIS |
| P2 | `geo-trade-policy-calculators` | Trade policy calculators: benefits and costs, restrictions, trading blocs, barrier removal | partial | wave 2: maritime — geo-trade-policy-calculators: no trade-to-GDP from World Bank NE.TRD.GNFS.ZS, no Viner creation and diversion arithmetic, no quota or subsidy or non-tariff restriction calculators, no trading-bloc or barrier-removal mode |
| P2 | `geo-trade-policy-interventions-feed` | Global trade-policy interventions feed | partial | wave 2: maritime — geo-trade-policy-interventions-feed: GTA endpoint and request body follow the public v1 data shape but were NOT verified against a live key; field mapping is defensive (absent = null); no WITS adapter |

## Equity research, M&A, alternatives (39; done 22)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P1 | `research-altman-z` | Altman Z-score with sector-aware model choice | done | FA |
| P1 | `research-analysis-verdict-cards` | Rule-based verdict cards (growth, profitability, financial health, valuation, risk and sentiment) | done | wave 2: research — research-analysis-verdict-cards: six rule-based verdicts (growth, profitability, financial health, valuation, risk, sentiment); each lists inputs, the rules tested with thresholds, and 'Not enough data' when inputs are m |
| P1 | `research-dupont-analysis` | DuPont ROE decomposition | done | FA |
| P1 | `research-fa-ratio-breadth` | Liquidity, leverage and return ratio set | done | FA |
| P1 | `research-fa-trend-charts` | Financial statement trend charts | done | FA |
| P1 | `research-form4-10b5-owned-after` | Form 4 trades with 10b5-1 flag, shares owned after, and 10b5-1 sales share | partial | wave 2: research — research-form4-10b5-owned-after: the XML-derived trades are a separate 'transactions' table (SEC XML, newest 12 filings) with a summary line, not added columns to the existing yfinance/metadata rows, because yfinance row |
| P1 | `research-ma-accretion-dilution` | Accretion or dilution, pro forma statements, sources and uses, and breakeven synergies | done | wave 2: mna — research-ma-accretion-dilution (backend: pro forma EPS, cash/debt/stock mix, breakeven synergies, projection) |
| P1 | `research-ma-deal-scanner` | SEC deal scanner and deal database with median statistics | partial | wave 2: mna — research-ma-deal-scanner: EDGAR FTS scan returns hits with Item 1.01/2.01 markers and null terms; deal-body parsing (target, acquirer, price, premium, consideration, advisors) is not built, so no premium medians or indus |
| P1 | `research-ma-football-field` | Football-field valuation summary | partial | wave 2: mna — research-ma-football-field: summary is computed from user-supplied ranges; pulling DCF/RV/DCFS outputs directly is UI or orchestrator wiring, not done |
| P1 | `research-ma-lbo-model` | LBO model with tranches, debt schedule, cash sweep and returns | done | wave 2: mna — research-ma-lbo-model (backend: sources and uses, tranches, amortisation, cash sweep, revolver, IRR/MOIC, sensitivity grid) |
| P1 | `research-overview-key-stats` | Overview key-stat panel | done | wave 2: research — research-overview-key-stats: DES overview key stats grouped (valuation, profitability, growth, balance sheet, dividends, trading) with units; 52-week position meter; cash, debt, FCF, average volume, float and shares outs |
| P1 | `research-peer-implied-price` | Implied price at peer-median multiples | partial | wave 2: research — research-peer-implied-price: the implied block ignores the ratio selection on the pane, and the '$' currency prefix is hard-coded. |
| P1 | `research-piotroski-fscore` | Piotroski F-score | done | FA |
| P1 | `research-reverse-dcf-implied-growth` | Reverse DCF: market-implied growth and terminal value share | partial | wave 2: research — research-reverse-dcf-implied-growth: the solver reads the provider quote (yfinance currentPrice); a MARK $ value typed on the pane is not sent to the backend, so the implied growth uses the provider price. A caller marke |
| P1 | `research-sentiment-composite` | Per-ticker sentiment composite and headline tone tally | partial | wave 2: research — research-sentiment-composite: the composite is placed in RV (per the port spec's RV-or-DES option), and it calls Awareness and yfinance OHLCV on each RV run within an 8 s timeout. The social component measures mention ch |
| P1 | `research-short-interest` | Short interest percent of float and days to cover | partial | wave 2: research — research-short-interest: built from yfinance info fields (keyless, already fetched). The FINRA bi-monthly consolidated short-interest file is not wired; the existing FINRA adapter covers dark-pool ATS volume, a different |
| P1 | `research-technical-rating` | Aggregate technical rating with buy and sell tallies | partial | wave 2: research — research-technical-rating: font family literal 'JetBrains Mono' in TECH.tsx instead of a theme token (nit). |
| P2 | `research-annuity-analysers` | Fixed, indexed, variable, inflation-indexed and stable-value annuity analysers | open |  |
| P2 | `research-beneish-mscore` | Beneish M-score earnings-manipulation test | done | FA |
| P2 | `research-dcf-growth-fade` | DCF growth fade toward terminal rate | done | wave 2: research — research-dcf-growth-fade: growth_fade manifest input (boolean, default off) glides stage-1 growth linearly to growth_terminal across the projection; DCF pane GROWTH Hold/Fade toggle; cashflow rows show growth; two-stage  |
| P2 | `research-ev-multiples-fcf-yield` | EV/EBITDA, EV/Revenue, P/S and FCF yield panel | done | FA |
| P2 | `research-filings-periodic-list` | Annual, quarterly, proxy and registration filing list | done | wave 2: research — research-filings-periodic-list: SEC submissions via existing sec_edgar adapter (cik_for, recent_filings), grouped into annual, quarterly, proxy and registration classes with index links; bounded 3 s timeout; explicit una |
| P2 | `research-graham-number` | Graham number and price comparison | done | FA |
| P2 | `research-hedge-fund-fee-net` | Gross versus net-of-fees performance with fee drag | partial | wave 2: mna — research-hedge-fund-fee-net: fee layer is in ALTV only; not yet added to the PERF series so it can agree with PERF statistics |
| P2 | `research-ma-exchange-ratio-collar` | Exchange ratio, collars, ownership split, contribution analysis, CVR and earnout valuation | done | wave 2: mna — research-ma-exchange-ratio-collar (backend: fixed, floating-value, ratio and value collars, payoff curve, ownership split, contribution, CVR/earnout PV) |
| P2 | `research-ma-fairness-premium` | Offer premium analysis and fairness process scorecard | done | wave 2: mna — research-ma-fairness-premium (backend: premiums vs 1-day, 4-week and 52-week high, benchmark quartiles, process scorecard with unknowns excluded) |
| P2 | `research-ma-synergies` | Cost and revenue synergy build with ramp, integration cost and probability-adjusted NPV | done | wave 2: mna — research-ma-synergies (backend: itemised cost and revenue synergies, ramp, probability, integration cost, NPV, premium ratio) |
| P2 | `research-monte-carlo-regression` | Monte Carlo valuation and premium or multiple regression | partial | wave 2: mna — research-monte-carlo-regression: seeded Monte Carlo over user-set growth/margin distributions is done as a standalone valuation; it is not yet wired onto the DCFS grid; the regression helper on deal-scanner output is not |
| P2 | `research-ownership-breakdown` | Insider versus institutional ownership breakdown | done | wave 2: research — research-ownership-breakdown: insider vs institutional Donut with derived other-holders slice and float-as-share-of-outstanding row; source and as-of shown |
| P2 | `research-private-capital-returns` | Private fund IRR, TVPI, DPI and RVPI from cash flows and NAV | done | wave 2: mna — research-private-capital-returns (backend: XIRR, TVPI, DPI, RVPI, ladder; undated flows rejected) |
| P2 | `research-real-estate-analysis` | Direct property and REIT analysis: NOI, cap rate, DCF value and financing | done | wave 2: mna — research-real-estate-analysis (backend: NOI, going-in cap rate, DCF with exit cap, loan schedule, DSCR, cash-on-cash) |
| P2 | `research-startup-valuation` | Startup valuation methods: VC method, Berkus, scorecard, First Chicago, risk-factor summation | done | wave 2: mna — research-startup-valuation (backend: VC method, Berkus, scorecard, First Chicago, risk-factor summation, consensus, required exit multiple) |
| P2 | `research-tips-ibond-real-yield` | TIPS and I-bond real-yield and inflation-scenario analyser | open |  |
| P3 | `research-commodity-basis` | Futures basis: contango or backwardation and annualised basis | open |  |
| P3 | `research-convertible-preferred` | Convertible bond conversion premium and bond floor; preferred current yield and call risk | open |  |
| P3 | `research-covered-call-analysis` | Covered-call strategy analysis: premium yield, breakeven and called-away return | open |  |
| P3 | `research-digital-asset-analysis` | Digital asset supply inflation and volume-to-market-cap analysis | open |  |
| P3 | `research-fa-csv-export` | Statement CSV export | done | FA |
| P3 | `research-sector-metrics` | Sector-specific valuation metrics | partial | wave 2: research — research-sector-metrics: bank NIM and efficiency ratio are omitted because the provider's company statistics do not carry them; biotech pipeline value is not built. Requires an FA-derived or user-entered source |

## News (25; done 6)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P1 | `news-ai-article-analysis` | Per-article AI analysis panel | partial | wave 2: newsintel — news-ai-article-analysis: NOT BUILT. Needs a per-story LLM analysis route (llm_router, cache per story id, model named) and an Analyse section in awareness/StoryDrawer.tsx; StoryDrawer is shared by TOP and NI, so it was  |
| P1 | `news-breaking-banner-priority` | Pinned breaking/flash banner and priority labels | partial | wave 2: newsfeed — news-breaking-banner-priority: banner Open opens the article; it does not open StoryDrawer. FLASH, BREAKING, URGENT and ROUTINE labels were not used, following the port_spec's Critical, High and Routine labels. |
| P1 | `news-correlation-signals` | Cross-story correlation signal detector | partial | wave 2: newsintel — news-correlation-signals: velocity spikes and keyword spikes not built; only co-coverage and corroborated-story signals exist, computed over the window in nsig.py _signals. |
| P1 | `news-geography-map` | News geography map and location counts | partial | wave 2: newsintel — news-geography-map: shading is by story count (WorldMap value mode), not by mean tone as the audit proposed; tone is shown in the Geography table. No new gazetteer was bundled; the viz kit's countryCentroid is used. |
| P1 | `news-holdings-in-news` | Holdings in the news | done | wave 2: newsfeed — news-holdings-in-news: Held filter in NI and TOP over open portfolio positions plus watchlist symbols (read-only; portfolio and watchlist modules loaded on demand). Shows story count per held symbol in the feed summary;  |
| P1 | `news-keyword-monitors` | Keyword monitors with match counter and row stripe | partial | wave 2: newsfeed — news-keyword-monitors: NOT DONE. Needs a SQLite monitor store modelled on reading_list_store.py, CRUD routes, a server-side scan on each refresh cycle with dedupe keys, and a Matches section in the drawer. No backend wor |
| P1 | `news-live-refresh-controls` | Live feed status, refresh interval selector and new-story count | partial | wave 2: newsfeed — news-live-refresh-controls: the status line is the pane's own text; it does not read ProviderHealthStrip. The 'new' counter resets when the query identity changes, and it can count rows from a previous query for one refr |
| P1 | `news-source-manager` | RSS source manager with add, edit, enable, test and probe | partial | wave 2: newsintel — news-source-manager: NOT BUILT. Needs a SQLite user-source registry with CRUD routes, a feed probe route (item count, newest timestamp, error text) routed through the existing RSSAdapter, and a Sources drawer in NI and T |
| P1 | `news-trending-tickers` | Trending tickers board from news mentions | done | wave 2: newsintel — news-trending-tickers: backend aggregator over awareness story symbols (mentions, bullish/bearish, signed mean tone, change vs previous equal window) rendered as a sortable board in NSIG Trending tab |
| P1 | `news-volume-deviation` | Category volume spike detector | done | wave 2: newsintel — news-volume-deviation: hourly per-topic counts over 168h, z-score vs zero-filled baseline with std floor 1, spike needs z>=3 and >=3 stories, warming state until 24 hours with stories (shows N of 24), sparkline of last 4 |
| P1 | `news-wire-vs-cluster` | Wire vs clusters view with velocity and related headlines | partial | wave 2: newsfeed — news-wire-vs-cluster: NOT DONE. The Wire / Stories toggle needs a story=false request option in top.py and ni.py, and per-story velocity needs item timestamps from the backend (awareness_news.py). Current rows are story- |
| P2 | `news-alert-notifications` | News alert notifications with per-type toggles | partial | wave 2: newsfeed — news-alert-notifications: NOT DONE. Monitor-hit and volume-spike alerts, per-type toggles, the one-hour launch cutoff and the NALRT delivered-alerts list all need alert_engine.py changes. Not started. |
| P2 | `news-article-actions` | Article reading pane actions | partial | wave 2: newsfeed — news-article-actions: Copy headline, Save as Markdown and Bookmark are in the drawer only, not on StoryRow. |
| P2 | `news-bookmarks-reading-list` | Bookmarks section and bookmark action | partial | wave 2: newsfeed — news-bookmarks-reading-list: StoryRow has no bookmark toggle (drawer only), and the drawer has no Saved section. Removing a bookmark deletes the reading-list row, so any read status on it is lost. |
| P2 | `news-entity-panel` | Feed-level entity counts for organisations, people and countries | partial | wave 2: newsfeed — news-entity-panel: the trending-tickers board does not yet share the aggregator (port_spec asked for this). |
| P2 | `news-feed-sentiment-share` | Feed-level bullish, neutral and bearish share bar | done | wave 2: newsfeed — news-feed-sentiment-share: stacked horizontal BarChart from the viz kit (positive / neutral / negative counts over the loaded rows) with mean tone; hidden with a 'needs 5 scored stories' note below five scored rows. Mean |
| P2 | `news-in-article-translate` | In-article translation to English | partial | wave 2: newsintel — news-in-article-translate: NOT BUILT. Needs POST /news/translate with a user-configured provider adapter, cache by story id and target language, and a Translate action in StoryDrawer; no unofficial endpoint by default. |
| P2 | `news-prediction-markets` | Prediction markets panel linked to headlines | partial | wave 2: newsintel — news-prediction-markets: no probability-history sparkline and no keyless Manifold source; POLY is reused per trending ticker (up to 3 Gamma calls per refresh). |
| P2 | `news-rtl-direction` | RTL and LTR reading direction toggle | open |  |
| P2 | `news-ticker-actions-menu` | Ticker quick actions and feed context menu | open |  |
| P2 | `news-ticker-strip` | Scrolling breaking-headline ticker strip | done | wave 2: newsfeed — news-ticker-strip: headline ticker in NI and TOP fed by NALRT (6 h window, importance 85+, rows need a publisher and a parseable time), CSS scroll paused on hover and focus, static scrollable list under prefers-reduced-m |
| P3 | `news-headline-sentiment-scale` | Headline sentiment with neutral band and scale tooltip | open |  |
| P3 | `news-incremental-loading` | Near-bottom incremental loading of the feed | partial | wave 2: newsfeed — news-incremental-loading: load-more is a button, not a near-bottom trigger, and there is no progressive partial rendering while loading. |
| P3 | `news-nearby-infrastructure` | Nearby infrastructure around an article location | open |  |
| P3 | `news-sort-control` | Feed sort control | done | wave 2: newsfeed — news-sort-control: Newest, Importance and Source tier sort on the loaded rows (stable, no refetch), persisted per pane (aw.ni.sort, aw.top.sort). |

## Quant lab & backtesting (41; done 14)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P0 | `quant-equity-drawdown-chart` | Equity curve with drawdown overlay | done | STRA / BTFW |
| P0 | `quant-multi-series-equity-overlay` | Multi-series equity comparison | done | PERF |
| P0 | `quant-purged-kfold-embargo` | Purged K-fold with embargo | done | STRA / BTFW |
| P0 | `quant-strategy-backtest-surface` | Run and inspect a strategy backtest from the editor | done | STRA / BTFW |
| P0 | `quant-walkforward-user-strategies` | Walk-forward validation of any strategy | done | STRA / BTFW |
| P1 | `quant-alpha-arena-llm-competition` | LLM agent trading competition (paper by default) | partial | wave 2: quant — quant-alpha-arena-llm-competition: no leverage (gross exposure is capped at 1x through weights, long and short both allowed). There is no separate Model Chat or Audit tab; the decision log and trade tape serve as the aud |
| P1 | `quant-arena-leaderboard` | Per-agent leaderboard with defined metrics | partial | wave 2: quant — quant-arena-leaderboard: no per-row equity sparkline. The viz kit has no sparkline component, and the rule forbids new ad-hoc SVG, so it needs a kit component first. |
| P1 | `quant-arima-forecast` | ARIMA fit and forecast | partial | wave 2: forecast — quant-arima-forecast: the ARIMA fit is conditional least squares and CSS for MA terms, not exact MLE; the 'holdout' calibration in the builder report is wrong, the calibration is in-sample on the last 120 fitted points ( |
| P1 | `quant-benchmark-comparison` | Benchmark-relative statistics | done | STRA / BTFW |
| P1 | `quant-decomposition-anomaly` | STL seasonal decomposition and anomaly flags | partial | wave 2: forecast — quant-decomposition-anomaly: STL is not implemented (classical additive only, labelled as such); isolation forest is not implemented (would need scikit-learn) |
| P1 | `quant-drawdown-episodes` | Drawdown episode table with peak, trough and recovery | done | STRA / BTFW |
| P1 | `quant-evaluation-report-bundle` | Evaluation report bundle | partial | wave 2: quant — quant-evaluation-report-bundle: the bundle covers arena data only. The IC, quantile, drawdown and OOS sections from the port spec need those items to exist first, so they are not in this package. |
| P1 | `quant-factor-exposure-regression` | OLS factor regression with coefficient table | partial | wave 2: factor — quant-factor-exposure-regression: residual series is returned by the backend but no residual plot is drawn in the FACT UI. |
| P1 | `quant-factor-ic-evaluation` | Information coefficient and ICIR | done | wave 2: factor — quant-factor-ic-evaluation: per-date cross-sectional Pearson and Spearman IC, mean, std, ICIR, t-stat, p-value (Student-t via incomplete beta), positive-IC rate, non-overlapping samples, IC time series with zero line (FA |
| P1 | `quant-factor-quantile-returns` | Factor quantile returns and spread | done | wave 2: factor — quant-factor-quantile-returns: bucketed forward returns, top-minus-bottom spread with t-test, monotonicity score, bucket sizes shown (FACT Quantiles tab, BarChart) |
| P1 | `quant-forecast-model-zoo-scorecard` | Forecast model zoo and accuracy scorecard | partial | wave 2: forecast — quant-forecast-model-zoo-scorecard: linear, ridge, lasso, elastic net and kNN regressors are not implemented (no scikit-learn dependency added, per the brief); only naive, seasonal naive, drift, Holt-Winters and ARIMA ar |
| P1 | `quant-hrp-cvar-optimizer` | HRP and CVaR-minimising portfolio construction | partial | wave 2: factor — quant-hrp-cvar-optimizer: CVaR is an approximate projected-subgradient solver (not a certified LP optimum) and is flagged as such in warnings; exponentially decayed scenario weights are NOT implemented. |
| P1 | `quant-metrics-kpi-grid` | Full backtest KPI and tail-risk statistics | done | STRA / BTFW |
| P1 | `quant-monthly-returns-heatmap` | Monthly returns heatmap | done | STRA / BTFW |
| P1 | `quant-probabilistic-fan-chart` | Probabilistic forecast fan chart with quantile bands | partial | wave 2: forecast — quant-probabilistic-fan-chart: skew-normal and Laplace-only ranking is partial (normal, Student-t, Laplace; no skew-normal); the fan is line-drawn, not an area band; the 25/75 quantile lines are computed but not drawn |
| P1 | `quant-random-signal-null-baseline` | Random-signal null baselines | done | STRA / BTFW |
| P1 | `quant-rolling-metrics-chart` | Rolling risk and return metrics | done | STRA / BTFW |
| P1 | `quant-trade-ledger-export` | Trade ledger with full CSV and JSON export | done | STRA / BTFW |
| P1 | `quant-var-monte-carlo` | Monte Carlo VaR beside parametric, historical and CVaR | partial | wave 2: forecast — quant-var-monte-carlo: the FCST risk view delivers the four-way comparison, but the PVAR function itself still rejects method=monte_carlo with an input_error (PVAR was out of scope and is unchanged). Follow-up: point PVA |
| P2 | `quant-approval-queue-kill-switch` | Approval queue and kill switch for agents | partial | wave 2: tradesafety — quant-approval-queue-kill-switch: the queue and kill switch are reachable through ORDQ; the quant screen itself does not link to ORDQ yet |
| P2 | `quant-cfa-analyses-sampling` | CFA-style quant analyses and sample-size calculator | open |  |
| P2 | `quant-deep-agent-factor-mining` | LLM-driven factor mining and model optimisation | open |  |
| P2 | `quant-distribution-analysis` | Return distribution, normality and distribution fits | partial | wave 2: forecast — quant-distribution-analysis: the returns histogram with percentile markers and normal/t overlays is NOT in the pane (the Histogram import was removed during the build); moments, percentiles and the fit table are present |
| P2 | `quant-factor-expression-pipeline` | Factor expression engine and data processors | partial | wave 2: factor — FACT value and size use a single current fundamentals snapshot from yfinance batch quote (look-ahead biased, labelled as such). Quality is reported unavailable (no free ROE history in wired providers). Factor expression  |
| P2 | `quant-incremental-scheduled-retrain` | Incremental learning, drift and scheduled retraining | open |  |
| P2 | `quant-indicator-signal-sweeps` | Indicator signal modes and parameter sweeps | open |  |
| P2 | `quant-live-signals-universe` | Ranked universe signal table | open |  |
| P2 | `quant-ml-label-generators` | Label generators for ML strategies | open |  |
| P2 | `quant-ml-model-library-selection` | ML model library with selection, ensembles and tuning | open |  |
| P2 | `quant-script-runner-notebook` | Generic quant script runner | open |  |
| P2 | `quant-slippage-walk-book` | Pre-trade slippage from an order-book walk | open |  |
| P2 | `quant-statsmodels-tests` | Stationarity, autocorrelation and causality tests | partial | wave 2: forecast — quant-statsmodels-tests: the ACF band is the white-noise 1.96/sqrt(n) bound, not Bartlett's formula; KPSS and ADF p-values are reported as critical-value verdicts, not interpolated p-values; the Granger test needs a seco |
| P2 | `quant-stress-scenario-set` | Nine standard crisis and macro stress scenarios | partial | wave 2: forecast — quant-stress-scenario-set: the six missing scenarios are implemented as dated windows over real history inside FCST (Risk tab), NOT added as hand-set shock sets in backend/showme/engine/services/stress_scenarios.py; stre |
| P2 | `quant-topk-dropout-strategy` | TopK-Dropout rotation strategy | open |  |
| P3 | `quant-as-quotes-pin-toxicity` | Avellaneda-Stoikov quotes and PIN toxic-flow score | open |  |
| P3 | `quant-deep-and-rl-models` | Reinforcement learning agents and sequence models (optional) | open |  |

## AI chat, agents, MCP (30; done 3)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P1 | `ai-agent-studio-crud` | Create, edit, save, delete, import and export custom LLM agents with a test query | partial | wave 2: agents — ai-agent-studio-crud: no raw JSON editor with schema validation in the UI (a structured form is used; server validation applies on save and import). No Workflows tab. |
| P1 | `ai-chat-multi-session` | Multi-session chat list with new, rename, delete and search | partial | wave 2: askchat — ai-chat-multi-session: ASK.tsx sidebar, Ctrl+N/F2 and client wiring not built (Phase B) |
| P1 | `ai-chat-streaming-answer` | Token-streamed LLM answers with Lite and Deep modes | partial | wave 2: askchat — ai-chat-streaming-answer: client reader, stop button and provisional-delta rendering not built (Phase B); the done.answer replaces provisional text by contract |
| P1 | `ai-conversational-llm-answer` | Free-form LLM answers grounded in tool results | done | wave 2: askchat — ai-conversational-llm-answer (backend: grounded LLM narration with numbered evidence citations; sentence-level validation drops sentences whose numbers are absent from the evidence payload; deterministic fallback) |
| P1 | `ai-destructive-tool-gate` | Destructive-tool gate and category exclusions for LLM tools | done | wave 2: askchat — ai-destructive-tool-gate (backend: assistant/ask_policy.py read-only category allow list, destructive category deny, explicit deny list for EMSX AIM TSOX FXGO BBGT EXEC ACCT LOTS PORT_WHATIF, portfolio default-deny with  |
| P1 | `ai-llm-multistep-tool-loop` | Multi-step LLM tool calling over terminal functions | done | wave 2: askchat — ai-llm-multistep-tool-loop (backend: Anthropic tool loop over LLM-callable function codes, max 6 steps, 60 s budget, 15 s per call, tool results passed as data; each call recorded with code, params, status, rows, elapsed |
| P1 | `ai-llm-provider-model-config` | Choose active LLM provider and model; see which providers are configured | partial | wave 2: llmcfg — ai-llm-provider-model-config: llm_router.py (planner-side docstring listing Mistral) is not unified with llm.py, and Mistral is not implemented (no real client written). Cost ledger is still llm.py only. |
| P1 | `ai-mcp-client-core` | MCP JSON-RPC client, schema validator, large-result store and job registry | partial | wave 2: mcp — ai-mcp-client-core: no job registry for long tool calls (reuse of job_runner not wired); no Anthropic/OpenAI tool-format conversion or self-test; secrets are stored in the registry file (0600) rather than the OS keychain |
| P1 | `ai-mcp-server-export` | Expose showMe data functions to external MCP clients with honest data labels | partial | wave 2: mcp — ai-mcp-server-export: no UI toggles or Export tab (Phase C). The Fincept 'exclude categories' concept is covered by the enable-category API only. The HTTP endpoint needs the sidecar token when SHOWME_AUTH_TOKEN is set; t |
| P1 | `ai-mcp-server-registry` | MCP server registry with marketplace install, custom stdio and remote servers, start, stop, restart and logs | partial | wave 2: mcp — ai-mcp-server-registry: no marketplace or UI (Phase C); autostart is triggered lazily by GET /api/mcp/servers, not from the app lifespan, because server.py was not edited; no install-confirm flow yet |
| P1 | `ai-mcp-tool-enable-matrix` | Per-server tool enable matrix with bulk enable, disable and search | partial | wave 2: mcp — ai-mcp-tool-enable-matrix: UI table, search and internal-vs-external counts not built (Phase C); internal showMe tools are not counted separately yet |
| P1 | `ai-planner-editable-steps` | Generate, edit, reorder and execute a multi-step plan with per-step status and history | partial | wave 2: askchat — ai-plan-rationale-card and ai-planner-editable-steps: UI only, not built (Phase B) |
| P1 | `ai-symbol-agent-live-default` | Evidence-based best-symbol ranking that runs real functions by default | partial | wave 2: agents — ai-symbol-agent-live-default: default live mode and the synthetic dry run are in place; per-candidate live/cached/failed counts were not re-verified in this review (outside this diff). |
| P1 | `ai-tool-activity-trace` | Per-call tool activity log with outcome, duration and background status | partial | wave 2: askchat — ai-tool-activity-trace: live status line for slow calls and background records not built; data-mode labels (live/cached/synthetic) are not yet attached per call |
| P2 | `ai-agent-memory-store` | Editable archival memory entries with type, add, delete and clear | partial | wave 2: agents — ai-agent-memory-store: memory is not embedded or searched; entries are injected as a list into the trace context only. The run does not feed an LLM because the test path is deterministic. |
| P2 | `ai-background-agent-tasks` | Background agent tasks with pause, resume, cancel, reply and detail view | open |  |
| P2 | `ai-chat-attach-file` | Attach a local file to a message | open |  |
| P2 | `ai-chat-export-markdown` | Export one or all conversations as Markdown or text; copy messages and code | partial | wave 2: askchat — ai-chat-export-markdown: copy-as-Markdown per message and code-block copy are UI work (Phase B) |
| P2 | `ai-guardrails-injection` | Agent guardrails, prompt-injection filter and compliance preset | open |  |
| P2 | `ai-plan-rationale-card` | Collapsible reasoning card streamed while the model reasons | partial | wave 2: askchat — ai-plan-rationale-card and ai-planner-editable-steps: UI only, not built (Phase B) |
| P2 | `ai-scheduled-ai-queries` | Cron-style scheduled agent queries with run history | partial | wave 2: agents — ai-scheduled-ai-queries: the scheduler is a timer inside the AGENT pane's AgentStudio component, so schedules run only while the AGENT pane is mounted, not for the whole app lifetime. Cron expressions are not supported ( |
| P2 | `ai-teams-multi-agent` | Agent teams with leader delegation or parallel merge | open |  |
| P2 | `ai-tool-catalog-browser` | Browsable tool catalog with filter, detail, usage and copy name | open |  |
| P2 | `ai-workflows-portfolio-templates` | Saved agent workflow templates with placeholders, run against a portfolio | partial | wave 2: agents — ai-workflows-portfolio-templates: only pure placeholder helpers exist in ui/src/lib/agent-studio.ts (findPlaceholders, fillTemplate, with refusal while values are missing). No saved workflow templates, no portfolio holdi |
| P3 | `ai-chat-shortcuts-regenerate` | Regenerate last answer, clear, new chat, rename and delete shortcuts | partial | wave 2: askchat — ai-chat-shortcuts-regenerate: UI work (Phase B); backend has no regenerate endpoint, the client resends the query |
| P3 | `ai-data-monitors` | Data monitors that check a condition on an interval and notify | open |  |
| P3 | `ai-prompt-optimizer` | Optimize draft prompt with AI | open |  |
| P3 | `ai-voice-dictation` | Push-to-talk dictation into the message box | open |  |
| P3 | `ai-workbench-cli-runner` | Run local coding agents (Claude Code or Codex CLI) with budget and concurrency limits | open |  |
| P3 | `ai-workbench-transcript-history` | Run history table with filters and an expandable transcript with export | open |  |

## Notes, reports, sheets, notebooks, editors (39; done 13)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P1 | `tools-node-paper-live-gate` | PAPER / LIVE execution mode with per-run banner and typed LIVE confirmation | partial | wave 2: nodeflow — tools-node-paper-live-gate: per-run PAPER/LIVE banner and typed LIVE dialog UI not built (engine gate is complete) |
| P1 | `tools-notebook-cells-runtime` | Notebook with code and Markdown cells, run cell, run all, clear outputs, move, duplicate and delete | partial | wave 2: notebook — tools-notebook-cells-runtime: no cell rename and no drag reorder from the navigator (navigator only jumps); no helper module import (sm is a global in every cell, not an importable module). |
| P1 | `tools-notebook-kernel-timeout` | Python environment choice, per-cell time limit and interrupt | partial | wave 2: notebook — tools-notebook-kernel-timeout: no environment picker. The pane runs the backend interpreter (frozen sidecar falls back to the first python on PATH) and shows its package versions; it does not offer a choice between NumPy |
| P1 | `tools-report-canvas-components` | Page canvas with a component palette (heading, text, table, chart, sparkline, stats, callout, code, quote, list, image, divider, page break) | done | wave 2: report — tools-report-canvas-components: palette of 15 block types (heading, text with safe Markdown, callout, quote, list, code, table, chart, sparkline, stat, price, fundamental, image, divider, page break, contents), Up/Down r |
| P1 | `tools-report-live-market-blocks` | Live market-data blocks: Fetch Price, Refresh Data and fundamentals stats block | partial | wave 2: report — tools-report-live-market-blocks: the Fundamental block reads the FA output by key (for example pb); the FA key names were not verified against a live response, so an unmatched key shows 'not returned' rather than a value |
| P1 | `tools-report-pdf-export` | Export report to paged PDF with running header, footer and page numbers | partial | wave 2: report — tools-report-pdf-export: the PDF is written by the system print dialog ('Save as PDF'), not by a generator. The running header and footer rely on Chromium @page margin boxes; this was verified by unit test of the CSS str |
| P1 | `tools-sheet-formula-engine` | Formula engine with about 70 Excel-style functions and live recalculation | partial | wave 2: sheet — tools-sheet-formula-engine: the CDE DSL parser is not shared (the overlap was not analysed). TEXT() supports numeric patterns only and returns #VALUE! for date codes. Multi-cell results in one cell return #VALUE! (no spi |
| P1 | `tools-sheet-grid-editing` | Editable spreadsheet grid with cell selection, formula bar, copy, cut, paste, paste values and row and column insert or delete | partial | wave 2: sheet — tools-sheet-grid-editing: no UI yet. The SHEET pane (virtualised editable grid, formula bar, selection, keyboard handling) is Phase B and is not built. |
| P1 | `tools-sheet-pane-bridge` | Send any data pane's table into a live sheet with as-of stamp | partial | wave 2: sheet — tools-sheet-pane-bridge: no UI and no 'Send to SHEET' action. The engine importRows and rowsOf are ready for Phase B; source-function-code and as-of stamp recording is not implemented. |
| P1 | `tools-sheet-xlsx-csv-io` | Import and export of XLSX and CSV with a row cap notice | partial | wave 2: sheet — tools-sheet-xlsx-csv-io: XLSX import and export not implemented (planned as a backend openpyxl route in Phase B). CSV is engine-only; no browser download or upload wiring and no row-cap notice yet. |
| P2 | `tools-docs-browser` | In-app documentation browser with categories and topic pages | done | wave 2: notesfiles — tools-docs-browser: DOCS pane with four bundled topics (getting started, data honesty, notes and files, keyboard shortcuts) plus a function reference generated per request from the manifest registry, with search and per- |
| P2 | `tools-files-managed-table` | Managed files table with name, type, source, size and added columns | done | wave 2: notesfiles — tools-files-managed-table: FILES pane table with Name, Type, Source, Size, Added, search, type and source filters, multi-select, and a Trash tab. |
| P2 | `tools-files-ops-rename-delete-open` | Rename, multi-select delete, open with default app, show in folder, save a copy | partial | wave 2: notesfiles — tools-files-ops-rename-delete-open: 'open with default app' and 'show in folder' for an individual file are not implemented. They need a new Tauri command such as reveal_path, which is outside this package. Only the exis |
| P2 | `tools-files-upload-saveas` | Upload files into storage and Save As with overwrite-failure handling | partial | wave 2: notesfiles — tools-files-upload-saveas: Save As is a text-content writer, not a native save dialog (the Tauri dialog plugin is not used). Save failures report one reason string per failure rather than separate categories for each cau |
| P2 | `tools-node-function-as-node` | Every data function usable as a workflow node | partial | wave 2: nodeflow — tools-node-function-as-node: function nodes take free-form JSON params because /api/function-index has no parameter schema; the UI must supply runFunction (for example via sidecarFetch /api/fn/{code}) and a real paramete |
| P2 | `tools-node-graph-canvas` | Visual node-graph canvas with ports, edges, minimap, drag-from-palette, copy, paste, duplicate and undo | partial | wave 2: nodeflow — tools-node-graph-canvas: canvas UI (pan/zoom, minimap, drag from palette, keyboard) not built; engine ops exist in ui/src/workflow/graph-ops.ts |
| P2 | `tools-node-import-export` | Workflow import and export as JSON, tolerant of unknown node types | done | wave 2: nodeflow — tools-node-import-export: exportWorkflow JSON with format and schemaVersion; importWorkflow never fails on unknown node types (counted by kind, incident edges dropped and counted), duplicate and mismatched edges dropped, |
| P2 | `tools-node-run-states` | Per-node execution states, run from a node, stop, run log and continue on fail | partial | wave 2: nodeflow — tools-node-run-states: run-state UI, output preview and run-log panel not built (engine emits onEvent and log) |
| P2 | `tools-notebook-ipynb` | Open and save Jupyter .ipynb notebooks | partial | wave 2: notebook — tools-notebook-ipynb: uses browser download and file input instead of the FILES store and the dialog plugin, so saved notebooks go to the user's Downloads folder rather than the app data dir. |
| P2 | `tools-notebook-library` | Curated example notebook library with difficulty filter | done | wave 2: notebook — tools-notebook-library: five bundled example notebooks in backend/examples (two existing tagged Beginner and Intermediate, three new tagged Beginner, Intermediate, Hard); tier filter with counts; Open as copy never overw |
| P2 | `tools-notes-markdown-editor` | Notes editor with title, Markdown body, category, priority, sentiment, tags and tickers | done | wave 2: notesfiles — tools-notes-markdown-editor: NOTE pane with title, Markdown body and live preview, category, priority, sentiment, tags and tickers; autosave after 2.5 s with a UTC saved stamp; Save, Cancel with discard prompt, Delete wi |
| P2 | `tools-report-html-export` | Self-contained HTML report export with embedded charts and images | partial | wave 2: report — tools-report-html-export: charts export as their data table (last 500 points); no PNG snapshot, because the viz kit does not expose a canvas handle. Export does not embed chart images. |
| P2 | `tools-report-templates` | Report template library: Corporate, Crypto, Fixed Income, Quant/Risk, Retail, Macro, Institutional, General | done | wave 2: report — tools-report-templates: Corporate, Crypto, Fixed income, Quant and risk, Macro, General; each binds real function codes, symbols are left empty, and the gallery lists the bound codes before a template is applied; a test  |
| P2 | `tools-report-themes-save-open` | Report themes, save and open of report document files, recent reports list | partial | wave 2: report — tools-report-themes-save-open: reports persist in runtime/reports as JSON, but the .fincept file extension and a file-picker Open from disk are not implemented; Open goes through the saved list. |
| P2 | `tools-sheet-finance-functions` | In-cell financial functions (NPV, IRR, XIRR, PMT, RATE, NPER) | partial | wave 2: sheet — tools-sheet-finance-functions: DCF and WACC are not linked to sheet cells as named references (needs Phase B and the pane's result exposure). |
| P2 | `tools-sheet-multi-sheet` | Multiple sheets with add, rename and delete (last-sheet guard) | partial | wave 2: sheet — tools-sheet-multi-sheet: no sheet tabs UI (Tabs primitive) yet; the model is complete. |
| P3 | `tools-devtools-datahub-inspector` | Live table of data-hub topics with subscribers, publishes, last publish and refresh, errors and state | open |  |
| P3 | `tools-files-preview` | Text file preview with size cap, binary detection and empty-file state | done | wave 2: notesfiles — tools-files-preview: text preview capped at 65,536 characters with an explicit notice and byte counts, NUL-byte binary detection, empty-file state, CSV shown as a grid, Markdown rendered safely. |
| P3 | `tools-files-storage-budget` | Storage used against a budget | done | wave 2: notesfiles — tools-files-storage-budget: storage used against an operator budget (MB, guideline, never blocks) in the footer with ProgressBar; no budget shows 'No budget set' rather than zero. |
| P3 | `tools-node-deploy-draft` | Deploy dialog that saves a workflow as a draft or runs it once | partial | wave 2: nodeflow — tools-node-deploy-draft: deploy dialog (save as draft, run once) and draft state in BOTS not built; no persistence layer added |
| P3 | `tools-node-palette-search` | Node palette with search and categories | partial | wave 2: nodeflow — tools-node-palette-search: palette UI and search over the catalog not built; catalog groups exist (NodeDef.group) |
| P3 | `tools-node-templates` | Workflow templates across research, trading, risk and reporting (15 samples) | partial | wave 2: nodeflow — tools-node-templates: templates not yet wired into TMPL or the workflow pane |
| P3 | `tools-notebook-navigator` | Cell navigator sidebar | done | wave 2: notebook — tools-notebook-navigator: toggleable Cells sidebar listing each cell with its type and status (running, ok, error, idle) and click to jump. |
| P3 | `tools-notes-export-markdown` | Export a note as a Markdown file into the File Manager | done | wave 2: notesfiles — tools-notes-export-markdown: NOTE export=true writes a .md file into the managed file store with source NOTE. |
| P3 | `tools-notes-llm-digest-weaker` | Sentiment-tagged notes and AI-assisted digests | open |  |
| P3 | `tools-notes-search-archive-favorites` | Notes list with search, category sidebar, favorites, archive and totals | done | wave 2: notesfiles — tools-notes-search-archive-favorites: list with views (Active, Favourites, Archived, All), category rail with counts, search over title/body/tags/symbols/category, sort by updated/title/priority, totals in the footer. |
| P3 | `tools-notes-ticker-links` | Ticker mentions in notes that open linked analysis panes | partial | wave 2: notesfiles — tools-notes-ticker-links: ticker chips open DES only. The Fincept menu choices (Equity Research, Equity Trading, News, Watchlist, Backtesting) and link-group broadcast are not wired. Per-note quote chips are not shown. |
| P3 | `tools-report-undo-preview` | Undo and redo in the report canvas and Ctrl+P print preview | done | wave 2: report — tools-report-undo-preview: bounded 200-step undo/redo with coalescing per property, Ctrl+Z, Ctrl+Shift+Z and Ctrl+Y, Ctrl+S save, Ctrl+P print; print preview in the pane |
| P3 | `tools-sheet-find-undo-stats` | Find text, undo and redo labelled by action, and a selection status bar (SUM, AVG, COUNT) | partial | wave 2: sheet — tools-sheet-find-undo-stats: no UI for find, undo menu labels or the status bar. Engine helpers only. |

## Settings, data sources, shell (23; done 3)

| Pri | Item | Fincept feature | Status | Where in showMe |
|---|---|---|---|---|
| P1 | `shell.api-key-credentials` | Per-provider API key entry with masking and stored-key status | partial | wave 2: llmcfg — shell.api-key-credentials: the legacy free-form keychain list in the Preferences Secrets section still uses the Tauri keychain, which is macOS-only (tauri/src/secrets.rs is cfg macos). It is kept below the provider rows  |
| P1 | `shell.table-filter-columns` | Row filter and column visibility on live tables | partial | wave 2: watch — shell.table-filter-columns: filter exists only in WATCH; no generic DataGrid text filter |
| P1 | `shell.world-map-widget` | Interactive world map widget with country shading and point markers | done | viz kit WorldMap — Natural Earth choropleth + clustered markers; mounted by GEO, NSIG, SOVR |
| P2 | `shell.asset-type-search` | Asset-type slash search: limit symbol search to stock, crypto, forex and others | partial | wave 2: settings — shell.asset-type-search: FX, ETF and INDEX always answer not_listed by design, so those prefixes never offer matches |
| P2 | `shell.connection-tester` | Per-connection test with TCP reachability and provider probe | partial | wave 2: settings — shell.connection-tester: not implemented; only the exchange key test exists (not reported) |
| P2 | `shell.connector-catalogue` | Data connector catalogue with about 100 connectors in 10 categories | open |  |
| P2 | `shell.connector-run-preview` | Run a connector with a command, preview the result and export CSV | open |  |
| P2 | `shell.data-mapping-wizard` | Five-step data mapping wizard from API response to schema | open |  |
| P2 | `shell.keybinding-editor` | Keybinding editor with key capture and collision check | partial | wave 2: settings — shell.keybinding-editor: not implemented (not in builder items_done or items_partial) |
| P2 | `shell.llm-provider-config` | LLM provider configuration: base URL, model fetch, test, system prompt, temperature, max tokens | done | wave 2: llmcfg — shell.llm-provider-config: base URL for OpenAI-compatible endpoints, model fetch, test, system prompt, temperature and max tokens; the sidecar routes are /api/llm/config, /api/llm/models, /api/llm/test and /api/keys |
| P2 | `shell.markdown-renderer` | CommonMark markdown rendering with a themed stylesheet for AI and briefing output | partial | wave 2: settings — shell.markdown-renderer: BRIEF output is not yet rendered through the Markdown component (BRIEF narrative is plain prose today). |
| P2 | `shell.mcp-agent-connect` | MCP server for external AI agents with one-click client config and activity log | partial | wave 2: mcp — shell.mcp-agent-connect: backend only. Export status and config routes, stdio and HTTP transports, and the activity log are present in part; the activity log for external calls is not built, and no UI (Phase C) or settin |
| P2 | `shell.notification-center` | Notification bell with history panel, unread count and desktop notifications | partial | wave 2: settings — shell.notification-center: desktop notification path not wired; toast category tagging left to callers. |
| P2 | `shell.notification-settings` | Notification type toggles and provider configuration | partial | wave 2: settings — shell.notification-settings: per-category switches (alerts, fills, news, system) control history recording only. Desktop notifications, AlertEngine wiring and provider settings are not done. Existing toast callers do not |
| P2 | `shell.storage-cache-sql` | Storage manager: disk usage, cache by category with clear, read-only SQL console, log files | partial | wave 2: settings — shell.storage-cache-sql: not implemented (not reported) |
| P2 | `shell.table-pagination` | Pagination bar with page size and offset and limit | done | wave 2: watch — shell.table-pagination: DataGrid opt-in pageSize pager with range, prev/next and rows-per-page; default grid unchanged |
| P2 | `shell.workspace-layout-files` | Save, open and delete named layouts, plus shareable workspace files | partial | wave 2: settings — shell.workspace-layout-files: per-pane state restore key not done; export captures the live layout only, not a saved preset by name. |
| P3 | `shell.connection-import-export` | Export and import connections with redacted secrets | partial | wave 2: settings — shell.connection-import-export: imported connections are previewed, not created. Creating one needs its keys, which the file never carries, so the user enters them per connection. |
| P3 | `shell.general-prefs-currency` | General preferences: last-window-close behaviour, interface language, display currency | partial | wave 2: settings — shell.general-prefs-currency: not implemented (not reported) |
| P3 | `shell.logging-settings-ui` | Logging settings: global level, per-tag overrides, output format, log folder | partial | wave 2: settings — shell.logging-settings-ui: not implemented (not reported) |
| P3 | `shell.python-env-manager` | Python environment and package manager with per-package install and upgrade | open |  |
| P3 | `shell.table-row-actions` | Inline action buttons in a table column with enabled and danger styles | partial | wave 2: watch — shell.table-row-actions: row remove is a column in WATCH; no generic opt-in row-action prop on DataGrid and no row context menu |
| P3 | `shell.voice-io` | Voice input and spoken replies: STT and TTS engines, wake trigger, mic gain | open |  |

