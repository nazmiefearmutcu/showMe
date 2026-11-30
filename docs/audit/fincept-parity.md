# Fincept Terminal parity ledger

Compared against `Fincept-Corporation/FinceptTerminal` `main` as cloned on
2026-11-12 (reference checkout: `D:\fincept-ref\src`, not part of this repo).

## Ground rules

- **Stack.** Fincept is C++/Qt6 with Python data scripts; showMe is
  React/TypeScript + Python + Tauri. Its UI code cannot be dropped in — every
  item below is implemented natively in showMe's own engine.
- **License.** Fincept is AGPL-3.0; showMe is MIT. Copying or translating
  Fincept source would make showMe a derivative work and force it to AGPL.
  Nothing in showMe is copied from Fincept: features are re-implemented from
  their published definitions (indicator formulas, drawing-tool behaviour).
  Changing this is an owner decision.
- **Login.** Fincept has no guest mode: the shell is hidden until an account
  session is validated against `api.fincept.in`, followed by a PIN gate and a
  10-minute idle lock (`app/WindowFrame_Auth.cpp`, `auth/AuthManager.cpp`).
  showMe mounts the terminal directly (`ui/src/main.tsx`, `ui/src/App.tsx`) —
  no account, sign-up or license gate. Keep it that way.

## Charts — verified in code and in the running app (2026-11-12)

Fincept's main chart is the embedded KLineChart library
(`resources/charts/klinechart.html`) with a Qt fallback.

| Capability | Fincept | showMe | Status |
|---|---|---|---|
| Chart types | solid / stroke / up-stroke candles, OHLC, area | + line, Heikin-Ashi | ahead |
| Studies exposed | 25 | 44 (all of Fincept's + SuperTrend, Ichimoku, Keltner, Donchian, Stoch RSI, UO, CMF, MFI, DEMA, TEMA, HMA, BBI, BIAS, MTM) | ahead |
| VWAP | session, no bands in the web chart | session / week / month / whole-window anchors, rolling window, σ bands | ahead |
| Pivots | standard / Camarilla / Woodie / Fibonacci | same four, previous-period basis | parity |
| Auto support / resistance | clusters every high and low | clusters confirmed swings only (no repaint) | ahead |
| Drawing tools | 15 | 15, with live preview, select / drag / reshape, persisted per symbol | parity+ |
| Scales | linear / percent / log | same | parity |
| Last-price line, high / low marks | yes | yes | parity |
| Position line, buy / sell at price | yes | every account's positions and working limit/stop levels on GP / HP / TECH / DES / CHGS (useChartTrading) | parity |
| Indicator alerts, bar replay, compare overlay, per-symbol layout | data monitors on an interval (chat mode); no bar replay, compare overlay or per-symbol layout | server-side indicator alerts (RSI, EMA, SMA, ATR, ADX, CCI, MACD; level and crossing) on an interval with notifications, plus bar replay, compare overlay and per-symbol layout | ahead |
| Timezone picker | per market | app setting, exchange, UTC or 19 cities, with a per-exchange automatic zone (chart/timezone.ts) | parity |

## Other screens — static inventory, NOT yet verified

Produced by a read-only code sweep of all 56 Fincept screens. Treat each line
as a lead to confirm before building; a renamed showMe feature may have been
missed.

**Visualisations missing in showMe**
- Options: max-pain profile, OI-by-strike bars, intraday OI, multi-straddle
  premium chart, PCR / max-pain header metrics, option-chain screener.
- 3D surface renderer and a wider surface catalogue (swaption, CDS, local vol).
- Interactive world map (conflict events, vessels, news geography).
- Node-link relationship graph (ownership / peers / supply chain).
- Trade-flow chord diagram with a partner table.
- Cumulative depth area chart and a time-and-sales tape for crypto.
- Holdings-level heatmap, rolling correlation / beta charts, monthly-returns
  heatmap, benchmark overlay in PERF.
- Prediction markets: price-history chart, order-book depth, leaderboard.

**Analytics missing in showMe**
- Interest-rate swap and CDS pricers; Altman Z and DuPont.
- M&A toolkit (accretion / dilution, LBO, exchange ratio), startup valuation
  methods, alternative-investment analysers.
- Custom index builder, goal planning, PME reports.
- Forecasting suite (probabilistic / quantile forecasts, seasonality, anomalies).
- Purged k-fold / embargo cross-validation in backtests.
- Macro breadth: BLS, Census, Eurostat, ONS, StatCan, CFTC COT, Comtrade,
  DBnomics browser, sovereign ratings, CKAN open-data explorer.

**Platform tools missing in showMe**
- Notes, file manager, report builder, spreadsheet with formulas / xlsx.
- Node / workflow editor, working notebook runtime (BQUANT is a stub).
- MCP server management, agent studio UI, multi-session chat.
- Order-approval queue and kill switch; basket and multi-account orders.
- Connector catalogue with a connection tester; data-mapping wizard.
- Settings: key rebinding, logging, notifications.

**Deliberately not copied**
- Account, profile, billing, support tickets, cloud sync, PIN lock.
- The FNCPT token wallet / staking screens.

**Where showMe is already ahead** (same sweep, same caveat): order-flow
heatmap (FLW), GEX ladder and IV surfaces, TCA, bot manager / supervisor,
tax lots and tax-loss harvesting, honest data-mode states and provenance,
Fear & Greed / VIX term structure, transcript sentiment.
