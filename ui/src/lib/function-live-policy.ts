/** Automatic display updates. Unknown commands and actions never run on a timer. */
const intervals = new Map<string, number>();
function group(seconds: number, codes: string) {
  for (const code of codes.split(/\s+/)) intervals.set(code, seconds * 1_000);
}
group(15, "ALLQ AV FXGO GMM HDS MOST MICRO OMON OVME GP HP TECH WEI PAPR ORDQ");
group(30, "AIM FXIP MEET TCA WB WCRS WHAL PORT ACCT READ LOTS ARENA FILES SWQ MKT");
group(60, "MAP SECT NI CN TOP BRIEF NALRT NSE SAT OVDV IVOL GLCO FLY WETR WIRP ONCH SOSC MSENT TRDH POLY BGAS BOIL NGAS CHGS OSA GREEKS BQUANT NSIG VSL WLT ASIA VSLS PLDR PHUB");
// Historical analytics and official calendars are read-only, but need a
// slower cadence than the quote stream. No optimizer, training or backtest
// command is included in these groups.
group(300, "PNAV ECO FORM4 ICX DEBT CRPR ANR ECST ECFC FXFC FXH SCAN EQS EVTS FTS SRCH GEX BETA CORR CRVF BTMM GC3D HVT MOSS RV REGM PVAR PCAS PFA MARS TLH TRA REBA STRS MGN PSC PORT_WHATIF MNA SURF SUPH QLAB PMHL");
group(3600, "DES FA ERN EE EREV VCAP ESG DVD DDIS CACT CACS IPO ISIN FLDS COUN PEOP SECF FSRC CSRC SPLC HFS FRH FRD APPL BMC CPF DAPI DARK DCF DCFS DDM DINE DPF LITM PIB SRSK TAUC TRAN WACC YAS FCST FACT COT GOV SOVR DEXP GTAI FIIF CIDX PMAC BISD CHMA IMFX OECD TEYC PMEX EVALRPT ECBS EUST STCA WBDA");

// These native panes already own a visibility-aware timer. One polling owner
// avoids duplicate calls. PORT and ANR have timers for separate store/API
// requests; those do not revalidate their useFunction payloads.
export const LEGACY_LIVE_POLLERS = new Set(
  "AIM CRPR DEBT FLY FORM4 FXIP GLCO ICX IVOL MEET MICRO MOST NALRT NI NSE OMON OVDV POLY SAT TCA TECH TOP TRDH WB WCRS WEI WETR WHAL WIRP ACCT".split(" "),
);

const safeActions = new Set(["list", "search", "get", "summary", "status"]);
const readActions: Record<string, ReadonlySet<string>> = {
  ARENA: new Set(["view", "report"]),
  PAPR: new Set(["overview"]),
  VCAP: new Set(["query", "versions"]),
  TAUC: new Set(["upcoming", "recent"]),
  FXH: new Set(["calc"]),
  MGN: new Set(["calc"]),
  PEOP: new Set(["stats"]),
  STRS: new Set(["compare", "custom"]),
  // The on-demand history view also clusters the history. Keep that
  // explicit computation on its existing input/Run path.
  REGM: new Set(["current"]),
};

function flagIs(value: unknown, expected: boolean): boolean {
  if (typeof value === "boolean") return value === expected;
  if (typeof value === "number") return value === (expected ? 1 : 0);
  if (typeof value === "string") {
    return (expected ? ["true", "1", "yes", "on"] : ["false", "0", "no", "off"])
      .includes(value.trim().toLowerCase());
  }
  return false;
}

export function functionLiveInterval(code: string, params: Record<string, unknown> = {}): number | null {
  const upper = code.toUpperCase();
  // A ticket preview is also a deliberate user action. Never turn either
  // submit=true or submit=false into an automatically repeated command.
  if (params.submit != null || flagIs(params.execute_functions, true) || flagIs(params.paper_mode, false)) return null;
  // FXGO shares the EMSX ticket handler when a ticket field is supplied;
  // only its default spot dealing board belongs on a timer.
  if (upper === "FXGO" && ["quantity", "qty", "side"].some((key) => params[key] != null)) return null;
  const action = String(params.action ?? "").trim().toLowerCase();
  if (params.action != null && !safeActions.has(action) && !readActions[upper]?.has(action)) return null;
  // CDE keeps its most recent operation in hook params. Only the explicit
  // list state is read-only; add/remove/evaluate must never be replayed.
  if (upper === "CDE") return action === "list" ? 30_000 : null;
  return intervals.get(upper) ?? null;
}
