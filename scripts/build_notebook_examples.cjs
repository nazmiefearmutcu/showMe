// Writes the BQUANT example notebook library (nbformat 4.5) and tags the two
// existing examples with showme metadata (tier, title, topic).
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

// Tag the two existing examples without changing their cells.
for (const [name, meta] of Object.entries({
  "01_quickstart.ipynb": { tier: "Beginner", title: "Quickstart", topic: "platform" },
  "02_backtest.ipynb": { tier: "Intermediate", title: "Backtest a symbol", topic: "strategy" },
})) {
  const file = path.join(root, name);
  const nb = JSON.parse(fs.readFileSync(file, "utf8"));
  nb.metadata = { ...(nb.metadata || {}), showme: meta };
  fs.writeFileSync(file, JSON.stringify(nb, null, 1) + "\n", "utf8");
}
console.log("examples written");
