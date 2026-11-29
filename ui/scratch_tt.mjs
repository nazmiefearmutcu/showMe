import fs from "node:fs";
const p = "src/viz/TradeTape.tsx";
let s = fs.readFileSync(p, "utf8");
const rep = (a, b) => { if (s.split(a).length !== 2) throw new Error("anchor: " + a.slice(0, 60)); s = s.replace(a, b); };
rep(`  const buffered = frozen ? Math.max(0, trades.length - frozen.length) : 0;`,
`  // Count prints that arrived after the snapshot by identity, not by length:
  // the parent keeps a capped list, so its length stops growing at the cap.
  const buffered = useMemo(() => {
    if (!frozen) return 0;
    const seen = new Set(frozen.map(tradeIdentity));
    let n = 0;
    for (const t of trades) if (!seen.has(tradeIdentity(t))) n++;
    return n;
  }, [frozen, trades]);`);
rep(`      onMouseLeave={resume}`,
`      onMouseLeave={(e) => {
        // Keyboard focus keeps the tape paused after the pointer leaves.
        if (!e.currentTarget.contains(document.activeElement)) resume();
      }}`);
rep(`/** Fixed row height in px; the windowing math depends on it. */`,
`/** Stable identity of a print for buffering: its id, else time, price and size. */
function tradeIdentity(t: TapeTrade): string {
  return t.id ?? \`\${t.t}|\${t.price}|\${t.size}|\${t.side ?? ""}\`;
}

/** Fixed row height in px; the windowing math depends on it. */`);
fs.writeFileSync(p, s);

const q = "src/design-system/DepthLadder.tsx";
let d = fs.readFileSync(q, "utf8");
const rep2 = (a, b) => { if (d.split(a).length !== 2) throw new Error("anchor2: " + a.slice(0, 60)); d = d.replace(a, b); };
rep2(`  const renderRow = (lvl: CumulativeLevel, side: "bid" | "ask") => (
    <tr
      key={\`\${side}-\${lvl.price}\`}`,
`  const renderRow = (lvl: CumulativeLevel, side: "bid" | "ask", index: number) => (
    <tr
      key={\`\${side}-\${index}\`}`);
rep2(`          {[...model.askRows].reverse().map((lvl) => renderRow(lvl, "ask"))}`,
`          {[...model.askRows].reverse().map((lvl, i, all) => renderRow(lvl, "ask", all.length - 1 - i))}`);
rep2(`          {model.bidRows.map((lvl) => renderRow(lvl, "bid"))}`,
`          {model.bidRows.map((lvl, i) => renderRow(lvl, "bid", i))}`);
rep2(`          {asOf ? <span> · as of {new Date(asOf).toLocaleTimeString()}</span> : null}`,
`          {asOfText ? <span> · as of {asOfText}</span> : null}`);
rep2(`  const hasLevels = model.bidRows.length > 0 || model.askRows.length > 0;`,
`  const hasLevels = model.bidRows.length > 0 || model.askRows.length > 0;
  const asOfMs = asOf ? Date.parse(asOf) : Number.NaN;
  // An unparseable timestamp is omitted rather than shown as "Invalid Date".
  const asOfText = Number.isFinite(asOfMs) ? new Date(asOfMs).toLocaleTimeString() : null;`);
fs.writeFileSync(q, d);
console.log("ok");
