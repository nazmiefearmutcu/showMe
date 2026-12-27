# showMe

<p align="center">
  <img src="docs/assets/hero.svg" alt="showMe — a local financial terminal" width="100%">
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT + NO CLAUDE" src="https://img.shields.io/badge/License-MIT%20%2B%20NO%20CLAUDE-blue.svg"></a>
  <img alt="Platform: Windows x64 | macOS ARM64 (source)" src="https://img.shields.io/badge/platform-Windows%20x64%20%7C%20macOS%20ARM64%20(source)-lightgrey">
  <img alt="Shell: Tauri 2" src="https://img.shields.io/badge/shell-Tauri%202-24c8db?logo=tauri&logoColor=white">
  <img alt="UI: React 18" src="https://img.shields.io/badge/ui-React%2018-61dafb?logo=react&logoColor=white">
  <img alt="Engine: Python 3.11+" src="https://img.shields.io/badge/engine-Python%203.11%2B-3776ab?logo=python&logoColor=white">
  <a href="https://github.com/nazmiefearmutcu/showMe/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/nazmiefearmutcu/showMe?color=dc5721"></a>
</p>

showMe is a local financial terminal for market research, scanning and portfolio analysis. A command palette opens tools by short function codes, while a Python backend retrieves data and performs the calculations.

Published releases ship a **Windows x64** installer, built with `packaging/build_windows.ps1`. The automated release workflow is set up for **macOS on Apple Silicon**, but no macOS build has been published yet; on a Mac, build from source.

## What you can do

- Review company financials, valuations, options, rates, economic releases and news.
- Scan markets across multiple timeframes and inspect individual candidates.
- Analyze portfolio exposure, correlations, scenarios and backtests.
- Work with financial charts, market maps, watchlists and saved terminal layouts.
- Configure data providers, optional model features and broker connections.

Representative function codes:

| Code | Tool |
| --- | --- |
| `FA` | Financial statements |
| `DCF` | Discounted cash-flow model |
| `GEX` | Options gamma-exposure analysis |
| `ECO` | Economic calendar |
| `CORR` | Correlation matrix |
| `PORT` | Portfolio analytics |

Available results depend on the selected instrument, provider and configuration. The function catalog can be inspected through the backend's `/api/function-index` endpoint and `npm run audit:functions`.

## Preview

### Market workspace

![showMe market workspace](docs/screenshots/01-cockpit.png)

### Function palette

![Function palette with recent tools and symbols](docs/screenshots/02-function-palette.png)

### World market map

![World market map and country table](docs/screenshots/03-world-market-map.png)

### Appearance

![Changing theme presets](docs/screenshots/05-themes.gif)

![World market map with the Matrix theme](docs/screenshots/04-matrix-theme.png)

## Architecture

```mermaid
flowchart LR
    Shell[Tauri and Rust shell] -->|starts and monitors| API[Local FastAPI service]
    UI[React and Vite interface] -->|HTTP and WebSocket| API
    API --> Engine[Financial functions and scanners]
    Engine --> Providers[Market and news providers]
    API --> Storage[Local settings and analytical storage]
    API --> Brokers[Configured broker adapters]
    API --> Models[Optional local models and cloud AI]
```

| Component | Responsibility |
| --- | --- |
| `tauri/` | Native window, menus, shortcuts, credentials and backend lifecycle |
| `ui/` | Command palette, function panes, charts, themes and terminal state |
| `backend/showme/` | API, financial engine, scanners, providers and integrations |
| `packaging/` | Python sidecar packaging and native release scripts |

The shell starts the Python sidecar on a loopback port and discovers that port from its startup output. A per-session token authenticates native UI requests. The backend runs calculations and maintains local state; provider requests, cloud AI calls and configured broker operations communicate with external services.

## Data and connections

Adapters include **Binance, yfinance, FRED, SEC EDGAR, GDELT, OpenFIGI, TreasuryDirect and RSS**. Some sources need credentials, have delayed coverage or impose rate and regional limits. Function contracts can report unavailable providers; a blank result can reflect missing source data rather than a calculation failure. Valuation models, Greeks and forecasts are calculated estimates.

The broker layer includes local paper trading, Alpaca paper trading and credential-based CCXT exchange adapters. Execution behavior depends on the configured connection and its permissions. Review the selected account and environment before using an execution function.

### Awareness: news, sentiment and calendars

News headlines, market and social sentiment, the economic calendar, company calendars (earnings, dividends, splits, IPOs), SEC filings, KAP disclosures (Borsa Istanbul), holidays and exchange sessions come from the **Awareness** markets service (`http://127.0.0.1:8086`, routes under `/v1/markets`). Every headline carries its publisher, publisher tier, quality verdict and the model that scored its sentiment; items below the standard quality floor are kept out of the news screens.

- **Installed app (Windows):** the installer ships the `awareness-markets` sidecar and showMe starts it on demand. Its store and model cache live in `%LOCALAPPDATA%\showme\awareness`. The first run downloads the language models, so data appears after a minute or two; until then the panes say Awareness is starting.
- **Development:** clone the Awareness repository next to your home folder and create its virtual environment; showMe starts `python -m awareness.markets.app` from `SHOWME_AWARENESS_HOME` (default `~/awareness`) when the service is not running.

```bash
git clone https://github.com/nazmiefearmutcu/awareness.git ~/awareness
cd ~/awareness
uv venv && uv pip install -e ".[ml]"
.venv/Scripts/python -m awareness.markets.app --port 8086   # or let showMe start it
curl http://127.0.0.1:8086/v1/markets/health
```

Settings: `SHOWME_AWARENESS_URL` (service address), `SHOWME_AWARENESS_AUTOSTART=0` (never start it), `SHOWME_AWARENESS_HOME` (development checkout), `SHOWME_AWARENESS_EXE` and `SHOWME_AWARENESS_DATA_DIR` (bundled sidecar path and its data folder). When a source is down, the panes say which provider and since when, instead of showing stale rows as current.

FinBERT sentiment and Whisper transcription use local model inference and may download weights on first use. Optional cloud LLM features require provider credentials and send requests to the selected service. Resource needs vary substantially by model.

## Get started

Download the Windows x64 installer (`showMe_<version>_x64-setup.exe`) from [Releases](https://github.com/nazmiefearmutcu/showMe/releases). macOS builds are not published yet; the build steps below cover both platforms.

For source development, install **Node.js 24**, **Python 3.11+**, **uv**, a **Rust toolchain** and the native build tools required by Tauri. On macOS, install the Xcode command-line tools.

```bash
git clone https://github.com/nazmiefearmutcu/showMe.git
cd showMe
npm ci
cd backend
uv sync --all-extras
cd ..
npm run tauri:dev
```

The native launcher looks for the backend virtual environment. `SHOWME_PYTHON` can select another Python interpreter with the backend installed.

For browser development, use two terminals from the repository root:

```bash
# Terminal 1
cd backend
uv run python -m showme.server --host 127.0.0.1 --port 8765
```

```bash
# Terminal 2
npm run dev
```

The browser interface runs at `http://localhost:5173`. Native-only features require the Tauri application.

## Development and packaging

```bash
# From the repository root
npm run test:backend
npm --workspace ui run test
npm run lint
npm run lint:py
```

Build the macOS sidecar and bundle with:

```bash
bash packaging/build_sidecar.sh
npm run tauri:build
```

Build the Windows installer, with the showme and Awareness sidecars, with:

```powershell
pwsh packaging/build_windows.ps1 -AwarenessRepo $HOME\awareness
```

Signing, notarization and updater publishing require the corresponding credentials and release configuration. See [Contributing](CONTRIBUTING.md) and [Security](SECURITY.md) for project guidance.

## License

[MIT + NO CLAUDE](LICENSE). Financial outputs are research tools and estimates, provided without investment advice or a guarantee of accuracy.

Created By Aylin (Entropiy)
