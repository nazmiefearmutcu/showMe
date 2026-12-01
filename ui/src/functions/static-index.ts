import type { FunctionEntry } from "@/lib/sidecar";

export const STATIC_FUNCTION_INDEX: FunctionEntry[] = [
  {
    "code": "ACCT",
    "name": "Multi-Account Aggregation",
    "category": "portfolio",
    "description": "Per-account position roll-up + cross-account exposure totals."
  },
  {
    "code": "AIM",
    "name": "Order Management",
    "category": "trade",
    "description": ""
  },
  {
    "code": "AKSH",
    "name": "China Endpoint Browser",
    "category": "macro",
    "description": "Curated keyless Eastmoney and Sina endpoints for China and Hong Kong markets: K-lines, quotes, rankings, Stock Connect flow, China macro reports and Sina quote lines, with typed parameters and honest provider states."
  },
  {
    "code": "ALLQ",
    "name": "Dealer Quotes (indicative, modeled)",
    "category": "bond",
    "description": ""
  },
  {
    "code": "ALRT",
    "name": "Alerts",
    "category": "misc",
    "description": ""
  },
  {
    "code": "ALTV",
    "name": "Alternatives Analyser",
    "category": "portfolio",
    "description": "Alternatives analyser: startup valuation methods with consensus, private-fund IRR/TVPI/DPI/RVPI, hedge-fund gross vs net-of-fee statistics with fee drag, and real-estate NOI/cap rate/DCF/cash-on-cash."
  },
  {
    "code": "ANR",
    "name": "Analyst Recommendations",
    "category": "equity",
    "description": "Strong Buy/Buy/Hold/Sell/Strong Sell distribution + 12-month price target (mean/median/min/max)."
  },
  {
    "code": "APPL",
    "name": "Industry Taxonomy",
    "category": "equity",
    "description": ""
  },
  {
    "code": "ARENA",
    "name": "Alpha Arena",
    "category": "portfolio",
    "description": "Paper-only LLM trading competition: several model agents trade the same hourly snapshot in separate paper books with fees and slippage. Leaderboard, decision log, equity curves and report bundle."
  },
  {
    "code": "ASIA",
    "name": "Asia Markets",
    "category": "screen",
    "description": "China A-share and Hong Kong boards, flows, holders and regional baskets from keyless public endpoints."
  },
  {
    "code": "AV",
    "name": "Audio/Video Archive",
    "category": "news",
    "description": ""
  },
  {
    "code": "BBGT",
    "name": "Multi-Asset Trade Ticket",
    "category": "trade",
    "description": ""
  },
  {
    "code": "BETA",
    "name": "CAPM Beta",
    "category": "equity",
    "description": "Target vs benchmark β = cov(r_i, r_m) / var(r_m). Multiple windows and benchmarks."
  },
  {
    "code": "BGAS",
    "name": "Natural Gas Spot",
    "category": "commodity",
    "description": ""
  },
  {
    "code": "BIO",
    "name": "Biometric Auth",
    "category": "misc",
    "description": ""
  },
  {
    "code": "BISD",
    "name": "BIS Statistics",
    "category": "macro",
    "description": "BIS statistics by country: private non-financial credit, real residential property prices and debt securities outstanding, with country and from-year filters."
  },
  {
    "code": "BLAK",
    "name": "Black-Litterman",
    "category": "portfolio",
    "description": "Posterior expected returns combining market prior with views."
  },
  {
    "code": "BMC",
    "name": "Market Concepts Education",
    "category": "misc",
    "description": ""
  },
  {
    "code": "BMTX",
    "name": "Backtest Matrix",
    "category": "portfolio",
    "description": "Run multiple strategies across a symbol universe in parallel."
  },
  {
    "code": "BOIL",
    "name": "Oil Spot",
    "category": "commodity",
    "description": ""
  },
  {
    "code": "BQL",
    "name": "ShowMe Query Language",
    "category": "api",
    "description": ""
  },
  {
    "code": "BQUANT",
    "name": "BQuant Notebook",
    "category": "api",
    "description": ""
  },
  {
    "code": "BRIEF",
    "name": "Daily Brief",
    "category": "news",
    "description": ""
  },
  {
    "code": "BTFW",
    "name": "Walk-Forward Backtest",
    "category": "portfolio",
    "description": "Run a registered strategy on historical OHLCV; equity curve + Sharpe + drawdown."
  },
  {
    "code": "BTMM",
    "name": "Country Rate Environment",
    "category": "macro",
    "description": "Central-bank policy-rate matrix from BIS CBPOL: latest rate, last move, 3M trend, country and region filters."
  },
  {
    "code": "BTUNE",
    "name": "Backtest Auto-Tuner",
    "category": "portfolio",
    "description": "Hyperparameter sweep over a strategy grid; rank by Sharpe / total return / Calmar."
  },
  {
    "code": "CACT",
    "name": "Corporate Actions",
    "category": "equity",
    "description": ""
  },
  {
    "code": "CDE",
    "name": "Custom Data Fields",
    "category": "misc",
    "description": ""
  },
  {
    "code": "CDSW",
    "name": "CDS Pricer",
    "category": "derivative",
    "description": "Single-name CDS from the protection buyer's side: flat hazard calibrated to a user-supplied spread and recovery (both required, never filled), upfront value and points, risky PV01, premium and protection leg PVs, model par spread, hazard rate, survival to maturity and survival curve chart. Uses the same Treasury discount curve as SWPM."
  },
  {
    "code": "CHGS",
    "name": "Chart Studies",
    "category": "chart",
    "description": ""
  },
  {
    "code": "CHMA",
    "name": "China Macro (NBS)",
    "category": "macro",
    "description": "China NBS macro series (CPI, PPI, GDP, PMI) from the Eastmoney datacenter with release dates and YoY/MoM labels."
  },
  {
    "code": "CIDX",
    "name": "Custom Index",
    "category": "portfolio",
    "description": "Custom index from a symbol list: ten weighting methods (equal, price, market cap, float-adjusted, capped market cap, inverse vol, minimum variance, risk parity, fundamental, momentum), a monthly, quarterly or annual rebalance, base-100 level versus a benchmark, constituents and CSV-ready series."
  },
  {
    "code": "CN",
    "name": "Company News",
    "category": "news",
    "description": ""
  },
  {
    "code": "CONX",
    "name": "Data Connectors",
    "category": "misc",
    "description": "Data connector catalogue with honest status, per-connector test, documented endpoint run with CSV export, five-step data mapping to saved datasets, read-only Python environment and stream-hub inspector."
  },
  {
    "code": "CORR",
    "name": "Correlation Matrix",
    "category": "portfolio",
    "description": "Pearson + Spearman + downside correlation for a symbol set."
  },
  {
    "code": "COT",
    "name": "Commitments of Traders",
    "category": "macro",
    "description": "CFTC Commitments of Traders: market search, weekly report table per trader group (Legacy, Disaggregated, TFF) with week-on-week changes, three-year percentiles and net-position and open-interest history, from the keyless CFTC public reporting API."
  },
  {
    "code": "COUN",
    "name": "Country Guide",
    "category": "macro",
    "description": ""
  },
  {
    "code": "CPF",
    "name": "Commodity Price Forecasts",
    "category": "commodity",
    "description": ""
  },
  {
    "code": "CRPR",
    "name": "Credit Rating Profile",
    "category": "bond",
    "description": ""
  },
  {
    "code": "CRVF",
    "name": "Yield Curve",
    "category": "bond",
    "description": ""
  },
  {
    "code": "CSRC",
    "name": "Commodity Screener",
    "category": "screen",
    "description": ""
  },
  {
    "code": "DAPI",
    "name": "ShowMe Data API",
    "category": "api",
    "description": ""
  },
  {
    "code": "DARK",
    "name": "Dark Pool Volume",
    "category": "equity",
    "description": "FINRA ATS (Alternative Trading System) weekly off-exchange volume by venue."
  },
  {
    "code": "DCF",
    "name": "Discounted Cash Flow",
    "category": "equity",
    "description": ""
  },
  {
    "code": "DCFS",
    "name": "DCF Sensitivity",
    "category": "equity",
    "description": "Discount-rate (cost of equity by default) × terminal-growth grid + ±20% input tornado."
  },
  {
    "code": "DDIS",
    "name": "Debt Distribution by Maturity",
    "category": "bond",
    "description": ""
  },
  {
    "code": "DDM",
    "name": "Dividend Discount Model",
    "category": "equity",
    "description": ""
  },
  {
    "code": "DEBT",
    "name": "Sovereign Debt Exposure",
    "category": "bond",
    "description": ""
  },
  {
    "code": "DES",
    "name": "Description",
    "category": "equity",
    "description": "Company summary — sector, market cap, employee count, IPO date, short description."
  },
  {
    "code": "DEXP",
    "name": "Data Explorer",
    "category": "macro",
    "description": "Macro data explorer over ten official sources (DBnomics, ECB, World Bank, Eurostat, BLS, FRED, ONS, Statistics Canada, BCB, EIA): presets, search, one normalised series."
  },
  {
    "code": "DINE",
    "name": "Restaurants",
    "category": "misc",
    "description": ""
  },
  {
    "code": "DOCS",
    "name": "Help",
    "category": "misc",
    "description": "Generated function reference built from the manifest registry; one page per function code."
  },
  {
    "code": "DPF",
    "name": "Dark Pool / ATS Volume",
    "category": "equity",
    "description": "FINRA-reported off-exchange (ATS) volume + dark-pool % of total."
  },
  {
    "code": "DVD",
    "name": "Dividends & Splits",
    "category": "equity",
    "description": ""
  },
  {
    "code": "ECBS",
    "name": "ECB Data Portal",
    "category": "macro",
    "description": "ECB Data Portal (SDMX) series browser: policy rates, euro-area HICP, GDP and unemployment presets, or any FLOW/KEY series, with the SDMX key shown and the policy-rate change history."
  },
  {
    "code": "ECFC",
    "name": "Economic Forecasts",
    "category": "macro",
    "description": ""
  },
  {
    "code": "ECO",
    "name": "Economic Calendar",
    "category": "macro",
    "description": ""
  },
  {
    "code": "ECST",
    "name": "Economic Statistics",
    "category": "macro",
    "description": ""
  },
  {
    "code": "EE",
    "name": "Earnings & Estimates",
    "category": "equity",
    "description": "Historical earnings (actual vs consensus) + surprise % + next report date."
  },
  {
    "code": "EMSX",
    "name": "Execution Management",
    "category": "trade",
    "description": ""
  },
  {
    "code": "EQS",
    "name": "Equity Screener",
    "category": "screen",
    "description": "DSL-based equity screener. Example: marketCap > 1000000000 AND pe < 15 AND sector = \"Technology\""
  },
  {
    "code": "EREV",
    "name": "Analyst Recommendation Momentum",
    "category": "equity",
    "description": "Analyst recommendation buckets month-over-month + revision velocity."
  },
  {
    "code": "ERN",
    "name": "Earnings Calendar",
    "category": "equity",
    "description": "Upcoming and recent earnings reports grouped by day, with reporting time, EPS estimate, estimate count and market cap."
  },
  {
    "code": "ESG",
    "name": "ESG Scores",
    "category": "equity",
    "description": ""
  },
  {
    "code": "EUST",
    "name": "Eurostat Indicators",
    "category": "macro",
    "description": "Eurostat GDP growth, unemployment, HICP inflation and population by country, with frequency choice, up to five countries side by side and the dataset filter string."
  },
  {
    "code": "EVALRPT",
    "name": "Evaluation Report",
    "category": "portfolio",
    "description": "Evaluation report bundle: IC, factor quantiles, drawdown and net return, and holdout (OOS) sections, with data source, date range, costs and sample size on the cover, every metric carrying its method and n, and skipped sections listed with reasons."
  },
  {
    "code": "EVTS",
    "name": "Corporate Events",
    "category": "news",
    "description": ""
  },
  {
    "code": "EXEC",
    "name": "Execution Monitor",
    "category": "trade",
    "description": "Live VWAP/TWAP slice-by-slice fill quality + pace tracking."
  },
  {
    "code": "FA",
    "name": "Financial Analysis",
    "category": "equity",
    "description": "Income statement + balance sheet + cash flow, 5-year trend."
  },
  {
    "code": "FACT",
    "name": "Factor Lab",
    "category": "portfolio",
    "description": "Factor research: momentum, low-volatility, value and size scores over a universe, per-date rank information coefficient with ICIR, quantile returns with the top-minus-bottom spread, and an OLS exposure regression with Newey-West t-stats."
  },
  {
    "code": "FCST",
    "name": "Forecast Lab",
    "category": "chart",
    "description": "Forecast Lab: ARIMA and Holt-Winters with a rolling-origin scorecard, fan chart, decomposition with anomaly flags, stationarity and serial tests, and four-way VaR."
  },
  {
    "code": "FIIF",
    "name": "Institutional Flows",
    "category": "equity",
    "description": "India FII/FPI and DII daily net flows in rupee crore from NSE (keyless): buy, sell and net per session, cumulative and rolling 5/20-session sums, built from locally stored sessions."
  },
  {
    "code": "FILES",
    "name": "File Manager",
    "category": "misc",
    "description": "Managed files under the app data folder: list, preview, upload, rename, recoverable delete and storage use."
  },
  {
    "code": "FLDS",
    "name": "Field Lookup",
    "category": "api",
    "description": ""
  },
  {
    "code": "FLW",
    "name": "FlowMap",
    "category": "chart",
    "description": "FlowMap depth heatmap: time-weighted order-book density as a price×time WebGL heatmap with live BBO, bars and CVD, streamed over the sidecar /ws/flowmap feed."
  },
  {
    "code": "FLY",
    "name": "Flight Tracking",
    "category": "misc",
    "description": ""
  },
  {
    "code": "FORM4",
    "name": "Insider Transactions",
    "category": "equity",
    "description": "Recent SEC Form 4 (insider) filings for the given ticker."
  },
  {
    "code": "FRD",
    "name": "FX Forward Rates",
    "category": "fx",
    "description": ""
  },
  {
    "code": "FRH",
    "name": "Funding Rate Heatmap",
    "category": "screen",
    "description": "Perpetual funding rates across Binance / Bybit / OKX (top 25 pairs)."
  },
  {
    "code": "FSRC",
    "name": "Fund Screener",
    "category": "screen",
    "description": ""
  },
  {
    "code": "FTS",
    "name": "SEC Full-Text Search",
    "category": "equity",
    "description": "Search SEC EDGAR filings by free text + form type + date range."
  },
  {
    "code": "FXFC",
    "name": "CIP FX Forward Path",
    "category": "fx",
    "description": ""
  },
  {
    "code": "FXGO",
    "name": "FX Trading",
    "category": "trade",
    "description": ""
  },
  {
    "code": "FXH",
    "name": "FX Hedge",
    "category": "fx",
    "description": "Forward-rate overlay calculator for foreign-currency exposure."
  },
  {
    "code": "FXIP",
    "name": "FX Information Portal",
    "category": "fx",
    "description": ""
  },
  {
    "code": "GC3D",
    "name": "Yield Curve Surface (live FRED)",
    "category": "bond",
    "description": ""
  },
  {
    "code": "GEO",
    "name": "Geopolitical Events Map",
    "category": "news",
    "description": "Geopolitical events on a world map: GDELT DOC headlines tagged by country (country precision), GDELT GEO places with feed coordinates, optional ACLED conflict events behind SHOWME_ACLED_KEY and SHOWME_ACLED_EMAIL, country hotspot ranking with sparklines, KPIs, and per-source status. No sample data."
  },
  {
    "code": "GEX",
    "name": "Gamma Exposure",
    "category": "derivative",
    "description": "Per-strike dealer gamma exposure + flip + walls."
  },
  {
    "code": "GLCO",
    "name": "Global Commodity Movers",
    "category": "commodity",
    "description": ""
  },
  {
    "code": "GMM",
    "name": "Global Macro Movers",
    "category": "macro",
    "description": ""
  },
  {
    "code": "GOAL",
    "name": "Goal Planning",
    "category": "portfolio",
    "description": "Retirement and goal planner: contributions, inflation, return assumptions (manual or proxy history), withdrawal phase, required monthly saving, and a seeded Monte Carlo success probability with percentile bands."
  },
  {
    "code": "GOV",
    "name": "Open Government Data",
    "category": "macro",
    "description": "Open government data: CKAN dataset and publisher search with CSV/JSON resource preview (data.gov, data.gov.uk, open.canada.ca, HDX or a custom CKAN portal), US Treasury Fiscal Data series, Census ACS state estimates and Congress.gov bills (key required)."
  },
  {
    "code": "GP",
    "name": "Price Graph",
    "category": "chart",
    "description": "Candlestick price history alias backed by ShowMe OHLCV adapters."
  },
  {
    "code": "GRAB",
    "name": "Screenshot Email",
    "category": "misc",
    "description": ""
  },
  {
    "code": "GREEKS",
    "name": "Portfolio Greeks",
    "category": "portfolio",
    "description": "Sum delta/gamma/vega/theta/rho across an option book."
  },
  {
    "code": "GTAI",
    "name": "Trade Policy Interventions",
    "category": "trade",
    "description": "Global Trade Alert feed of tariff, subsidy and other trade-policy interventions, filtered by implementing country and keyword; needs a free GTA key and says so when it is missing."
  },
  {
    "code": "HDS",
    "name": "Holders",
    "category": "equity",
    "description": ""
  },
  {
    "code": "HFS",
    "name": "Holder Search",
    "category": "equity",
    "description": "13F reverse lookup — list filers holding a given issuer / CUSIP."
  },
  {
    "code": "HP",
    "name": "Historical Price",
    "category": "chart",
    "description": "Historical OHLCV table alias backed by ShowMe OHLCV adapters."
  },
  {
    "code": "HVT",
    "name": "Historical Volatility Trends",
    "category": "derivative",
    "description": ""
  },
  {
    "code": "ICX",
    "name": "Index Constituents",
    "category": "screen",
    "description": "Major equity index constituents (Wikipedia-backed cache)."
  },
  {
    "code": "IMFX",
    "name": "IMF Indicator Explorer",
    "category": "macro",
    "description": "IMF DataMapper indicators for chosen ISO3 countries and years, with gaps shown as gaps, unit and scale from DataMapper metadata, and a searchable indicator list."
  },
  {
    "code": "IPO",
    "name": "IPO Calendar",
    "category": "equity",
    "description": "Priced, upcoming, filed and withdrawn IPOs with price or range, shares offered and deal size."
  },
  {
    "code": "CACS",
    "name": "Corporate Action Calendar",
    "category": "macro",
    "description": "Market-wide dividends and splits by ex-date: US from Zacks, Borsa Istanbul from KAP, with yield, pay date, market cap and split factor."
  },
  {
    "code": "ISIN",
    "name": "Symbol Cross-Reference",
    "category": "api",
    "description": "Resolve ISIN/CUSIP/SEDOL/Ticker → OpenFIGI canonical record + cross IDs."
  },
  {
    "code": "IVOL",
    "name": "Implied Vol Surface",
    "category": "derivative",
    "description": ""
  },
  {
    "code": "LANG",
    "name": "Language Switch",
    "category": "misc",
    "description": ""
  },
  {
    "code": "LITM",
    "name": "Litigation Monitor",
    "category": "equity",
    "description": "Recent 8-K Item 1.03/1.04/3.03 filings — bankruptcy, mine safety, security holder rights."
  },
  {
    "code": "LOTS",
    "name": "Tax Lots",
    "category": "portfolio",
    "description": "Open / list / sell tax lots with FIFO/LIFO/HIFO/specific-id selection."
  },
  {
    "code": "MAP",
    "name": "Market Map",
    "category": "screen",
    "description": "World markets, country equities, sectors, indices and crypto in one interactive treemap."
  },
  {
    "code": "MARS",
    "name": "Multi-Asset Risk",
    "category": "portfolio",
    "description": ""
  },
  {
    "code": "MCP",
    "name": "MCP Servers",
    "category": "api",
    "description": "MCP Servers registry snapshot: external MCP servers with runtime status, tool counts and last errors, plus the showMe categories exported to MCP clients. Read-only; never starts a server."
  },
  {
    "code": "MEET",
    "name": "Meeting Briefings — World Events",
    "category": "comm",
    "description": "World-events tracker — country calendar + tagged headlines with countdowns and spot alerts."
  },
  {
    "code": "MGN",
    "name": "Cross-Account Margin",
    "category": "portfolio",
    "description": "Margin requirements + buying power per account."
  },
  {
    "code": "MICRO",
    "name": "Market Microstructure",
    "category": "screen",
    "description": "Order-book depth, imbalance, spread and Kyle's lambda proxy."
  },
  {
    "code": "MKT",
    "name": "Market Board",
    "category": "screen",
    "description": "User-built multi-panel market board: three persisted columns of symbol panels with live quotes, per-panel transport state and last-good snapshot age."
  },
  {
    "code": "MLSIG",
    "name": "ML Signal Classifier",
    "category": "portfolio",
    "description": "Train a classifier on technical features → predict next N-day direction."
  },
  {
    "code": "MNA",
    "name": "M&A Toolkit",
    "category": "equity",
    "description": "M&A toolkit: LBO returns with debt schedule, accretion/dilution, exchange ratio and collars, synergy NPV, offer premium and football field, seeded Monte Carlo simulation, and SEC merger-filing scan."
  },
  {
    "code": "MOSS",
    "name": "Most Volatile",
    "category": "screen",
    "description": "Realised volatility leaderboard across watchlist or universe."
  },
  {
    "code": "MOST",
    "name": "Most Active",
    "category": "screen",
    "description": ""
  },
  {
    "code": "MSENT",
    "name": "Market Sentiment",
    "category": "news",
    "description": "CNN Fear & Greed, crypto Fear & Greed, VIX term structure and social buzz from Awareness."
  },
  {
    "code": "NGAS",
    "name": "Natural Gas",
    "category": "commodity",
    "description": ""
  },
  {
    "code": "NI",
    "name": "News by Topic",
    "category": "news",
    "description": ""
  },
  {
    "code": "NALRT",
    "name": "Critical News Alerts",
    "category": "news",
    "description": "Ranks live headlines by market impact and raises critical/high news alerts."
  },
  {
    "code": "NOTE",
    "name": "Notes",
    "category": "misc",
    "description": "Local Markdown notes with categories, tags, tickers, favourites, archive and .md export."
  },
  {
    "code": "NSE",
    "name": "News Search Engine",
    "category": "news",
    "description": ""
  },
  {
    "code": "NSIG",
    "name": "News Signals",
    "category": "news",
    "description": "Trending tickers from news mentions, category volume spikes against a 24-hour-minimum baseline, cross-story ticker signals, a country geography count and prediction markets matched to the top tickers, all derived from Awareness story leads."
  },
  {
    "code": "OECD",
    "name": "OECD Dataset Explorer",
    "category": "macro",
    "description": "OECD SDMX dataflows with a searchable catalogue, frequency and country controls, the SDMX key shown, and candidate keys when a key is ambiguous."
  },
  {
    "code": "OMON",
    "name": "Option Monitor",
    "category": "derivative",
    "description": ""
  },
  {
    "code": "ONCH",
    "name": "On-Chain Metrics",
    "category": "misc",
    "description": "Crypto on-chain: fees, hash rate, active addresses, gas, mempool."
  },
  {
    "code": "ORDQ",
    "name": "Order Queue & Kill Switch",
    "category": "trade",
    "description": "Approval queue, pre-trade risk limits, safety event log and per-order broker latency, read from the local trading-safety store. Mutations go through the typed-confirmation routes."
  },
  {
    "code": "OSA",
    "name": "Option Strategy Analysis",
    "category": "derivative",
    "description": ""
  },
  {
    "code": "OVDV",
    "name": "FX Option Volatility Surface",
    "category": "fx",
    "description": ""
  },
  {
    "code": "OVME",
    "name": "Option Valuation",
    "category": "derivative",
    "description": ""
  },
  {
    "code": "PAPR",
    "name": "Paper Trading",
    "category": "trade",
    "description": "PAPER portfolios: persistent fills with slippage and fees, live marks, limit and stop fills, crypto leverage with liquidation estimates, replication, baskets, broadcast and target-position orders."
  },
  {
    "code": "PCAS",
    "name": "PCA Factor Stress",
    "category": "portfolio",
    "description": "Apply k-σ shock along principal components (correlated stress)."
  },
  {
    "code": "PEOP",
    "name": "People Search",
    "category": "comm",
    "description": "Search executives, analysts, and contacts (local directory)."
  },
  {
    "code": "PFA",
    "name": "Performance Attribution (Brinson)",
    "category": "portfolio",
    "description": "Brinson-Hood-Beebower attribution by sector — allocation + selection + interaction."
  },
  {
    "code": "PHUB",
    "name": "Portfolio Analytics Hub",
    "category": "portfolio",
    "description": "Which analytics hub sections the local tax-lot ledger can fill today, with the reason for any that cannot."
  },
  {
    "code": "PIB",
    "name": "Public Information Book",
    "category": "equity",
    "description": ""
  },
  {
    "code": "PMAC",
    "name": "Portfolio Macro Sensitivity",
    "category": "portfolio",
    "description": "Regresses the book's monthly return on monthly changes in CPI, unemployment, the 10-year Treasury yield and the high-yield spread (FRED, keyless). Historical association only."
  },
  {
    "code": "PMEX",
    "name": "Public Market Equivalent",
    "category": "portfolio",
    "description": "Kaplan-Schoar PME and direct alpha of the tax-lot ledger's dated cash flows against a benchmark index."
  },
  {
    "code": "PNAV",
    "name": "Portfolio NAV & Returns",
    "category": "portfolio",
    "description": "Daily NAV and cash-flow-adjusted TWR from the local tax-lot ledger, with benchmark comparison, drawdowns, rolling risk, return distribution with VaR/CVaR, relative metrics, labelled Monte Carlo and holdings correlation."
  },
  {
    "code": "POLY",
    "name": "Polymarket",
    "category": "misc",
    "description": "Prediction-market odds (Polymarket public CLOB markets)."
  },
  {
    "code": "PORT",
    "name": "Portfolio Analytics",
    "category": "portfolio",
    "description": ""
  },
  {
    "code": "PORT_OPT",
    "name": "Portfolio Optimizer",
    "category": "portfolio",
    "description": "Markowitz min-vol / max-Sharpe / risk-parity / efficient frontier."
  },
  {
    "code": "PORT_WHATIF",
    "name": "Portfolio What-If",
    "category": "portfolio",
    "description": ""
  },
  {
    "code": "PSC",
    "name": "Position Sizing Calculator",
    "category": "portfolio",
    "description": "Risk-based position sizing with R-multiples and Kelly fraction."
  },
  {
    "code": "PVAR",
    "name": "Position-level VaR / MCR",
    "category": "portfolio",
    "description": "Per-symbol marginal contribution to portfolio risk + parametric VaR decomposition."
  },
  {
    "code": "QLAB",
    "name": "Quant Lab",
    "category": "portfolio",
    "description": "Quant lab: label generators, factor expressions, TopK-Dropout rotation, CFA statistics, order-book slippage walk and Avellaneda-Stoikov quotes."
  },
  {
    "code": "QLEX",
    "name": "Pricing and risk explorer",
    "category": "derivative",
    "description": "Curated local pricing and risk endpoints with typed parameter forms, table, chart, JSON and CSV views; each result states its assumptions and source."
  },
  {
    "code": "READ",
    "name": "Personalized News (For You)",
    "category": "news",
    "description": ""
  },
  {
    "code": "REBA",
    "name": "Portfolio Rebalancer",
    "category": "portfolio",
    "description": "Compute orders to bring current portfolio to target weights."
  },
  {
    "code": "REGM",
    "name": "Market Regime",
    "category": "macro",
    "description": "Classify regime via trend + vol + drawdown + curve, optionally cluster history."
  },
  {
    "code": "RMAP",
    "name": "Relationship Map",
    "category": "equity",
    "description": "Ticker-centred node-link graph of holders (HDS), officers (DES CEO, FORM4 insiders), peers (RV), approximate supply-chain partners (SPLC) and recent SEC filings (8-K, 10-K, 10-Q). Every edge names its source and as-of date; failing sources are reported, not drawn."
  },
  {
    "code": "RPAR",
    "name": "Risk Parity (ERC)",
    "category": "portfolio",
    "description": "Compute equal-risk-contribution weights for given universe."
  },
  {
    "code": "RPT",
    "name": "Report Builder",
    "category": "misc",
    "description": "Report Builder document store: list, save, open and delete report JSON documents kept in the app data folder. The canvas, templates and HTML/PDF export run in the pane."
  },
  {
    "code": "RV",
    "name": "Relative Valuation",
    "category": "equity",
    "description": ""
  },
  {
    "code": "SAT",
    "name": "Satellite Imagery",
    "category": "misc",
    "description": "Sentinel-2 true-color PNG + NDVI stats for a bbox + date window."
  },
  {
    "code": "SECF",
    "name": "Security Finder",
    "category": "screen",
    "description": ""
  },
  {
    "code": "SECT",
    "name": "Sector Heatmap",
    "category": "screen",
    "description": "S&P 500 sector ETF day/MTD/QTD/YTD performance heatmap."
  },
  {
    "code": "SHEET",
    "name": "Spreadsheet",
    "category": "misc",
    "description": "Local spreadsheet: report whether the autosaved workspace exists on this machine (status only; never returns rows)."
  },
  {
    "code": "SOSC",
    "name": "Social Sentiment",
    "category": "news",
    "description": ""
  },
  {
    "code": "SOVR",
    "name": "Sovereign Monitor",
    "category": "macro",
    "description": "Sovereign 10Y yields by country from keyless OECD series, spreads in bp against Germany, the US, Japan and China, agency ratings from the sovereign ratings table, ECB euro-area AAA benchmark. CDS is reported as unavailable (no free licensable source)."
  },
  {
    "code": "SPLC",
    "name": "Supply Chain (approximate)",
    "category": "equity",
    "description": ""
  },
  {
    "code": "SRCH",
    "name": "Sovereign Curve Screener",
    "category": "screen",
    "description": ""
  },
  {
    "code": "SRSK",
    "name": "Sovereign Risk",
    "category": "bond",
    "description": ""
  },
  {
    "code": "STCA",
    "name": "Statistics Canada",
    "category": "macro",
    "description": "Canadian GDP, CPI, labour force and housing starts from Statistics Canada (keyless WDS), with table and vector ids and a dimension finder."
  },
  {
    "code": "STRS",
    "name": "Portfolio Stress Test",
    "category": "portfolio",
    "description": "Apply historical and custom shock scenarios to portfolio."
  },
  {
    "code": "SUPH",
    "name": "Supply History",
    "category": "misc",
    "description": "Crypto supply history: implied circulating supply over time (market cap over price) with reported total and max supply as reference lines. Burn history is a gap."
  },
  {
    "code": "SURF",
    "name": "Surface Catalogue",
    "category": "misc",
    "description": "Grouped catalogue of every surface showMe draws, with data tier and views, plus computed keyless surfaces (OAS, forward curve, crack/crush, realised vol, policy path, FX forward points, basket VaR, rolling beta and drawdown, PCA, stress P&L, user CSV)."
  },
  {
    "code": "SWPM",
    "name": "Swap Manager",
    "category": "derivative",
    "description": "Plain-vanilla fixed-vs-floating IRS on the FRED Treasury par-yield curve: swap value to payer or receiver, par swap rate, fixed and floating leg PVs, DV01 by leg (+1bp re-bootstrap), fixed and floating cash-flow schedules, optional SOFR first fixing, curve table and leg-PV chart. Fixed rate is required for swap value and fixed leg (input_required otherwise)."
  },
  {
    "code": "SWQ",
    "name": "Swap Quote",
    "category": "misc",
    "description": "Read-only Solana swap quote preview: indicative output, minimum received at slippage, reported price impact and route legs. Never signs or submits."
  },
  {
    "code": "TAUC",
    "name": "Treasury Auction Calendar",
    "category": "bond",
    "description": "Upcoming + recent Treasury auctions (Bills/Notes/Bonds/TIPS/FRN)."
  },
  {
    "code": "TAXR",
    "name": "Tax-Year Realized Report",
    "category": "portfolio",
    "description": "Realized gains and losses for one tax year from the local tax-lot ledger: short and long term split, each sale, and wash-sale flags on loss sales. Informational only."
  },
  {
    "code": "TCA",
    "name": "Trade Cost Analysis",
    "category": "trade",
    "description": "Implementation shortfall, slippage, opportunity cost across fills."
  },
  {
    "code": "TECH",
    "name": "Technical Indicators",
    "category": "chart",
    "description": "30+ technical indicators (RSI/MACD/ATR/Bollinger/Stochastic/ADX/OBV/Ichimoku/...)"
  },
  {
    "code": "TEYC",
    "name": "Trading Economics Country Data",
    "category": "macro",
    "description": "Trading Economics country indicators and government bond yield curve by country; key-required state when TRADINGECONOMICS_API_KEY is unset."
  },
  {
    "code": "TLDR",
    "name": "Daily TL;DR",
    "category": "news",
    "description": "LLM-summarised portfolio + watchlist day in 5 bullets."
  },
  {
    "code": "TLH",
    "name": "Tax-Loss Harvesting",
    "category": "portfolio",
    "description": "Suggest loss lots to sell, estimate tax savings, propose wash-sale-safe swaps."
  },
  {
    "code": "TOP",
    "name": "Top News",
    "category": "news",
    "description": ""
  },
  {
    "code": "TPCL",
    "name": "Trade Policy Calculator",
    "category": "trade",
    "description": "Tariff cost and benefit for a user-set import value, elasticity and tariff: tariff revenue, deadweight loss, barrier-removal efficiency gain and a sensitivity grid, with formulas shown."
  },
  {
    "code": "TRA",
    "name": "Total Return Analysis",
    "category": "portfolio",
    "description": ""
  },
  {
    "code": "TRAN",
    "name": "Earnings Transcript or Release",
    "category": "news",
    "description": ""
  },
  {
    "code": "TRDF",
    "name": "Trade Flows",
    "category": "macro",
    "description": "Bilateral trade for a reporter country and year from UN Comtrade (keyless public preview): partner table with exports, imports, balance, share and year-on-year change, top partners for a chord view, and the HS 2-digit chapter breakdown. Gaps are null; provider failures are reported, never filled."
  },
  {
    "code": "TRDH",
    "name": "Trading Hours",
    "category": "macro",
    "description": "Per-exchange trading session status + next open/close (UTC)."
  },
  {
    "code": "TRQA",
    "name": "Transcript & Press Release Q&A",
    "category": "news",
    "description": "Run a list of questions against an earnings transcript, an audio transcript, or the latest 8-K earnings press release (labelled by document_type)."
  },
  {
    "code": "TSAR",
    "name": "Transcript Search",
    "category": "news",
    "description": "Search across stored earnings call transcripts (FTS5)."
  },
  {
    "code": "TSOX",
    "name": "Treasury Order Entry",
    "category": "trade",
    "description": ""
  },
  {
    "code": "VCAP",
    "name": "Venture Capital Research",
    "category": "macro",
    "description": "Source-aware global, country, Turkey and crypto investment research, provenance and release history."
  },
  {
    "code": "VSL",
    "name": "Maritime",
    "category": "news",
    "description": "Live vessel positions from AISStream aggregated into a local store: fleet snapshot, IMO/MMSI lookup, bounding-box area search, per-vessel track, port place search and destination routes."
  },
  {
    "code": "WACC",
    "name": "Weighted Average Cost of Capital",
    "category": "equity",
    "description": ""
  },
  {
    "code": "WB",
    "name": "World Bonds",
    "category": "bond",
    "description": ""
  },
  {
    "code": "WBDA",
    "name": "World Bank Explorer",
    "category": "macro",
    "description": "Searchable World Bank country and indicator explorer with year presets, chart, table and multi-country comparison."
  },
  {
    "code": "WCRS",
    "name": "World Cross Rates",
    "category": "fx",
    "description": ""
  },
  {
    "code": "WEI",
    "name": "World Equity Indices",
    "category": "screen",
    "description": ""
  },
  {
    "code": "WETR",
    "name": "Weather Trends",
    "category": "commodity",
    "description": ""
  },
  {
    "code": "WHAL",
    "name": "Whale Alerts",
    "category": "misc",
    "description": "Large on-chain transfers + balance moves (Glassnode + Etherscan + Mempool)."
  },
  {
    "code": "WIRP",
    "name": "World Interest Rate Probability",
    "category": "macro",
    "description": ""
  },
  {
    "code": "WLT",
    "name": "Wallet",
    "category": "misc",
    "description": "Read-only public-address wallet: holdings with USD value and share, and classified SWAP, SEND, RECEIVE or OTHER activity. No key, no signing."
  },
  {
    "code": "YAS",
    "name": "Yield & Spread Analytics",
    "category": "bond",
    "description": ""
  }
];
