# showMe × Fincept Terminal — parity programme report

Status: **complete for every item that can be built without a paid feed, a signed account or a new
dependency** (2026-11-30). Integration branch `parity/lead`; nothing merged into `main` or the owner's
working tree, nothing pushed.

## What was asked

Compare showMe with Fincept Terminal screen by screen, replace every place where showMe is weaker
(charts and visualisation first), leave nothing that Fincept has and showMe lacks, and exceed
Fincept's quality — while keeping showMe's no-forced-login advantage.

## How the work was organised

* **Base:** `parity/base`, a snapshot of the owner's working tree at the start. The owner's tree and
  `main` were never modified or pushed.
* **Integration branch:** `parity/lead` (worktree `D:\showme-parity\lead`). Every package was built on
  its own branch `parity/<wave>-<package>` (worktrees under `D:\showme-parity\wt\`), reviewed
  adversarially, then merged with `--no-ff` and verified (ruff, the changed backend tests plus the
  audit gates, pane-parameter contract, tsc, ESLint with zero warnings, vitest for the touched areas).
* **Audit:** 57 Fincept screens in 16 groups: 430 verified gaps, plus 141 features where showMe was
  already at parity or ahead (`D:\showme-parity\audit\*.json`, status in `_status.json`, rendered to
  `docs/audit/fincept-parity-backlog.md`).
* **Waves (216 packages):** shared visualisation kit and wave 1 (16), wave 2 (30), wave 3 (34),
  wave 4 (65), wave 5 (33), wave 6 (18 + 5), wave 7 (11), wave 8 (4). Each package: one builder (continuing up to
  three rounds until every item was done), then one adversarial reviewer who fixed what they found.
* **Independent adjudication:** after waves 5, 6 and 7 every item was re-judged against the merged code
  by a separate judge, and every "done" or "blocked" verdict was then attacked by a skeptic who had to
  refute it with file evidence. Only verdicts that survived count as done; everything else went into
  the next wave with the judge's and skeptic's exact gap text.
* **Central integration** (done by the orchestrator): function registry, static catalogue,
  live-refresh policy, catalogue usage help, DAPI route catalogue, pane-parameter contract, gates.

## Result

| | count |
|---|---|
| Verified gaps | 430 |
| Done | 411 |
| Partial / open | 0 / 0 |
| Blocked (paid feed, licensed data, signed account) | 16 |
| Won't do (out of scope, with reason) | 3 |
| New function codes | 63 (143 → 206) |
| Shared viz kit components | 14 (`ui/src/viz/`) |
| Commits on `parity/lead` | 900+ |

New function codes: AKSH ALTV ARENA ASIA BISD CDSW CHMA CIDX CONX COT DEXP DOCS ECBS EUST EVALRPT FACM
FACT FCST FIIF FILES GEO GOAL GOV GTAI IMFX MCP MKT MNA NINF NOTE NSIG OECD ORDQ PAPR PERF PHUB PLDR
PMAC PMEX PMHL PNAV POLYD QLAB QLEX RMAP RPT SCRAPE SECTOR SHEET SOVR STCA SUPH SURF SWPM SWQ TAXR TEYC
TPCL TRDF VSL VSLS WBDA WLT.

Shared viz kit: TimeSeriesChart (line/area/bar/scatter, unit scaling, crosshair, PNG/CSV export with
provenance), BarChart, Heatmap, Histogram, DepthChart, TradeTape, Surface3D and SurfaceView (3D,
heat, lines, table with one shared selection and a remembered view), Treemap, Donut, NetworkGraph,
ChordDiagram (balance-coloured ribbons), WorldMap (trails, heading arrows), VizFrame.

Where showMe now goes beyond Fincept (examples): every panel states source and as-of; missing values
are gaps, never zeros; official yield curves for the US, euro area, Japan and Canada with dated views
and same-date overlays; live keyless sovereign and macro explorers (ECB, Eurostat, Statistics Canada,
World Bank, OECD, DBnomics, FRED); option strategy legs checked against the listed chain before a
paper send; one LLM provider list and one cost ledger with a daily cap and a per-task ceiling; no
forced login anywhere.

## Verification

* Full backend suite on a clean snapshot of `parity/lead`: 13,743 passed (wave-7 head; one
  websocket order-stream test failed once under parallel load and passes alone), 0 real failures (one pre-existing
  failure on the base, `tests/test_websocket_auth.py::test_map_stream_accepts_token_subprotocol_and_cleans_up`,
  is deselected and reported; it is flaky under load and also fails on `parity/base`).
* Full UI suite: 1,125 files, 10,597 tests passed, 0 failed. `tsc --noEmit` clean, ESLint zero
  warnings, ruff clean.
* Tauri shell: `cargo check` clean after the native CSV dialog and notebook changes.
* Audit gates: truth gate (T1–T9), offline honesty (T10), data-mode vocabulary and declaration, DAPI
  route catalogue, pane-parameter contract, seed/handler parity, manual-refresh-control ban,
  poll-pattern guard.
* Live visual QA in the running app (isolated data folder, port 8791, headless Playwright): every new
  or changed pane of waves 5–6 (77 panes) opened with no error boundary and no console error;
  screenshots inspected.

Defects found only by live checks and fixed on `parity/lead` (examples):
FRED stalls custom User-Agents (keyless CSV now uses httpx's own); OECD's new SDMX API needs a structure
Accept header and the DSD key order; Statistics Canada locks its tables from midnight to 8:30 a.m.
Eastern (HTTP 409, now named); CoinGecko's keyless token price endpoint takes one contract per request
(wallet holdings priced nothing for two or more tokens; now one per request with a cap and a note);
PMEX warnings overflowed the pane; CRVF showed an equity symbol on a sovereign curve; MKT showed
"−0.00%"; the poll guard took STCA.tsx for TCA.tsx; ICX and GEX carried unsanctioned data modes;
EVALRPT dropped a rebalance's turnover cost on a bar without returns and left bucket means out of its
exports.

## Blocked and won't-do items

Blocked (each with everything buildable around it done, and an honest not-configured state):
ECB and non-Fed market-implied meeting probabilities (licensed OIS / FedWatch feeds); WTO time series
(subscription key); Trading Economics forecast and yield curve (paid key); CDS spreads (licensed quote
feed); equity Level 2 depth (broker or exchange feed); FX forward points beyond 3M for non-USD legs
(no keyless 1M/6M/1Y short-rate series); Polymarket open-orders blotter (signed wallet account); Kotak Neo lot sizes (signed session for its
scrip master);
Alpha Arena live execution (signed exchange account plus an owner decision); Zerodha adapter (paid
Kite Connect subscription); exchange option freeze quantities (licensed feed); UN/LOCODE port bundle
(UNECE refused access, HTTP 403); vessel route progress (AIS carries no origin); XLS (BIFF) read and
write (no installed reader/writer, no new dependencies).

Won't do: launching coding-agent CLIs from inside the terminal (security; showMe exposes its
functions over MCP instead); Indian NFO and US OPRA chain breadth (broker account / licensed feed);
reinforcement-learning and deep sequence models (would need torch-scale dependencies; Fincept marks
them optional too).

Owner rules that overrode spec wording: no manual Refresh buttons and no auto-refresh toggles (data
updates automatically); no new npm or pip dependencies.

## Licence

Fincept Terminal is AGPL-3.0; showMe is MIT. No Fincept code was copied: every feature was
re-implemented from Fincept's observable behaviour and showMe's own conventions. Copying Fincept code
verbatim would require relicensing showMe under the AGPL — that is the owner's decision and was not
taken.

## Incidents

* **node_modules (wave 2):** three builder agents ran `npm ci` / `npm install` inside their worktrees.
  The worktrees' `node_modules` were junctions to the owner's `C:\Users\Kullanıcı\showme\node_modules`,
  so those runs pruned the owner's installed dependencies. They were restored from the owner's own
  unchanged `package-lock.json` with `npm ci` (no tracked file changed); every worktree now links to a
  private install at `D:\showme-parity\deps`, and the agent instructions forbid package installs.
* **Disk full (wave 4):** the C: drive reached 0 MB from test temp files. Temporary folders were
  cleaned and every tool now writes its temp files to `D:\showme-parity\tmp`.

## Not merged, not pushed

Nothing was merged into the owner's working tree or `main`, and nothing was pushed. Merging
`parity/lead` is the owner's decision.
