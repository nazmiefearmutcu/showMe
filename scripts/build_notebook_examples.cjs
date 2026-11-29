// Writes the BQUANT example notebook library (nbformat 4.5, every cell has an id).
// Run: node scripts/build_notebook_examples.cjs
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..", "backend", "examples");

function md(id, text) {
  return { cell_type: "markdown", id, metadata: {}, source: text.split(/(?<=\n)/) };
}
function code(id, text) {
  return { cell_type: "code", id, metadata: {}, execution_count: null, outputs: [], source: text.split(/(?<=\n)/) };
}
function notebook(meta, cells) {
  return {
    cells,
    metadata: {
      kernelspec: { display_name: "Python 3", language: "python", name: "python3" },
      language_info: { name: "python" },
      showme: meta,
    },
    nbformat: 4,
    nbformat_minor: 5,
  };
}

const library = {
  // Quickstart and backtest call sm.fn in the kernel. The earlier HTTP versions
  // sent no X-ShowMe-Token and failed with 401 whenever the sidecar requires one.
  "01_quickstart.ipynb": notebook(
    { tier: "Beginner", title: "Quickstart", topic: "platform" },
    [
      md("d1b2c3d4-0001-4000-8000-000000000001", "# showMe Quickstart\n\nRun showMe functions from a notebook with `sm.fn(code, **params)`. Each call returns the payload the panes render: `data`, `sources`, `warnings` and `fetched_at`.\n\n- `sm.codes()` lists the registered function codes.\n- A missing provider shows up in `warnings` and as an empty `data`, never as a zero.\n\nThe `sm` helper calls the engine inside this kernel, so no server address or token is needed.\n"),
      code("d1b2c3d4-0002-4000-8000-000000000002", "print(len(sm.codes()), \"registered functions\")\n\ndes = sm.fn(\"DES\", symbol=\"MSFT\")\nprint(\"sources:\", des.get(\"sources\"), \"| fetched:\", des.get(\"fetched_at\"))\ndes.get(\"data\")\n"),
      code("d1b2c3d4-0003-4000-8000-000000000003", "# Upcoming high-impact calendar rows (MEET). Empty means the provider returned none.\nmeet = sm.fn(\"MEET\", impact=\"high\")\nupcoming = (meet.get(\"data\") or {}).get(\"upcoming\") or []\nfor row in upcoming[:5]:\n    print(row.get(\"when_utc\"), \"-\", row.get(\"title\"))\nif not upcoming:\n    print(\"No rows:\", meet.get(\"warnings\"))\n"),
    ],
  ),
  "02_backtest.ipynb": notebook(
    { tier: "Intermediate", title: "Backtest a symbol", topic: "strategy" },
    [
      md("d2b2c3d4-0001-4000-8000-000000000001", "# Backtest a symbol (paper, deterministic)\n\nThe `BTFW` function runs the bundled walk-forward backtest on the same engine the bots use. No keys are required; results are computed locally.\n"),
      code("d2b2c3d4-0002-4000-8000-000000000002", "bt = sm.fn(\"BTFW\", symbol=\"BTCUSDT\", interval=\"1h\", days=90)\nprint(\"sources:\", bt.get(\"sources\"), \"| warnings:\", len(bt.get(\"warnings\") or []))\ndata = bt.get(\"data\") or {}\nprint(\"keys:\", list(data)[:12])\n"),
      code("d2b2c3d4-0003-4000-8000-000000000003", "# Risk parity weights across a mixed universe (RPAR)\nrpar = sm.fn(\"RPAR\", symbols=\"AAPL,MSFT,BTCUSDT,EURUSD,GC=F\", live_risk=\"true\")\nmeta = rpar.get(\"metadata\") or {}\nprint(\"fallback:\", meta.get(\"fallback\"), meta.get(\"fallback_reason\"))\n(rpar.get(\"data\") or {}).get(\"rows\", [])[:5]\n"),
      md("d2b2c3d4-0004-4000-8000-000000000004", "Extend freely: every pane's exact payload is reproducible here, so notebook work and terminal work share one contract.\n"),
    ],
  ),
  "03_company_snapshot.ipynb": notebook(
    { tier: "Beginner", title: "Company snapshot", topic: "equity" },
    [
      md("a1b2c3d4-0001-4000-8000-000000000001", "# Company snapshot\n\nRun one showMe function from a notebook and read its payload.\n\n`sm.fn(code, **params)` runs the same handler the panes use and returns `data`, `sources`, `warnings` and `fetched_at`. Missing values stay `None`; nothing is filled in.\n"),
      code("a1b2c3d4-0002-4000-8000-000000000002", "payload = sm.fn(\"DES\", symbol=\"AAPL\")\nprint(\"sources:\", payload.get(\"sources\"))\nprint(\"warnings:\", payload.get(\"warnings\"))\npayload.get(\"data\")\n"),
      md("a1b2c3d4-0003-4000-8000-000000000003", "If the payload shows a warning or an empty `data`, the provider is down or the symbol is unknown. That is the honest answer; do not replace it with a guess.\n"),
    ],
  ),
  "04_price_history.ipynb": notebook(
    { tier: "Intermediate", title: "Price history as a table", topic: "equity" },
    [
      md("b1b2c3d4-0001-4000-8000-000000000001", "# Price history as a table\n\nTurn a price payload into a pandas DataFrame and keep only the rows that have a close.\n"),
      code("b1b2c3d4-0002-4000-8000-000000000002", "import pandas as pd\n\npayload = sm.fn(\"GP\", symbol=\"AAPL\")\nrows = payload.get(\"data\")\nif isinstance(rows, list) and rows:\n    frame = pd.DataFrame(rows)\n    frame\nelse:\n    print(\"No rows returned:\", payload.get(\"warnings\"))\n"),
      code("b1b2c3d4-0003-4000-8000-000000000003", "# Drop rows without a close instead of treating them as zero.\nif \"close\" in locals().get(\"frame\", pd.DataFrame()).columns:\n    closed = frame.dropna(subset=[\"close\"])\n    print(len(closed), \"rows with a close\")\n"),
    ],
  ),
  "05_read_a_payload_honestly.ipynb": notebook(
    { tier: "Hard", title: "Read a payload honestly", topic: "platform" },
    [
      md("c1b2c3d4-0001-4000-8000-000000000001", "# Read a payload honestly\n\nEvery showMe payload says where it came from and when it was fetched. This notebook lists the sources of several functions and counts the gaps in each result instead of assuming they are complete.\n"),
      code("c1b2c3d4-0002-4000-8000-000000000002", "def gap_count(value):\n    \"\"\"Count None entries in nested lists and dicts (a missing value is a gap, not a zero).\"\"\"\n    if value is None:\n        return 1\n    if isinstance(value, dict):\n        return sum(gap_count(v) for v in value.values())\n    if isinstance(value, list):\n        return sum(gap_count(v) for v in value)\n    return 0\n\nreport = []\nfor code in (\"DES\", \"GP\"):\n    payload = sm.fn(code, symbol=\"AAPL\")\n    report.append({\n        \"code\": code,\n        \"sources\": payload.get(\"sources\"),\n        \"fetched_at\": payload.get(\"fetched_at\"),\n        \"warnings\": len(payload.get(\"warnings\") or []),\n        \"gaps\": gap_count(payload.get(\"data\")),\n    })\nreport\n"),
      md("c1b2c3d4-0003-4000-8000-000000000003", "A result with sources and no gaps can still be stale. Compare `fetched_at` with the time you ran the cell before you use the number.\n"),
    ],
  ),
};

for (const [name, nb] of Object.entries(library)) {
  fs.writeFileSync(path.join(root, name), JSON.stringify(nb, null, 1) + "\n", "utf8");
}

console.log("examples written");
