/**
 * showMe viz kit — world geometry for maps.
 *
 * Country shapes are Natural Earth 1:110m (public domain) as packaged by
 * world-atlas 2.0.2 (ISC), vendored at ./geo/countries-110m.json. This module
 * decodes the TopoJSON, projects it (Natural Earth I by default, or
 * equirectangular) and maps each shape to ISO 3166 codes so data keyed by
 * alpha-2, alpha-3, numeric code or name can be joined to it.
 */
import atlas from "./geo/countries-110m.json";

export type LonLat = [number, number];

export interface Country {
  /** ISO 3166-1 numeric code as a 3-digit string ("840"), or null for disputed areas. */
  numeric: string | null;
  iso2: string | null;
  iso3: string | null;
  name: string;
  /** Polygons → rings → [lon, lat] points. */
  polygons: LonLat[][][];
}

export type CountryKeyKind = "iso2" | "iso3" | "numeric" | "name";

/* numeric → [alpha-2, alpha-3] for every shape in the atlas. */
const ISO: Record<string, [string, string]> = {
  "004": ["AF", "AFG"], "008": ["AL", "ALB"], "010": ["AQ", "ATA"], "012": ["DZ", "DZA"], "024": ["AO", "AGO"],
  "031": ["AZ", "AZE"], "032": ["AR", "ARG"], "036": ["AU", "AUS"], "040": ["AT", "AUT"], "044": ["BS", "BHS"],
  "050": ["BD", "BGD"], "051": ["AM", "ARM"], "056": ["BE", "BEL"], "064": ["BT", "BTN"], "068": ["BO", "BOL"],
  "070": ["BA", "BIH"], "072": ["BW", "BWA"], "076": ["BR", "BRA"], "084": ["BZ", "BLZ"], "090": ["SB", "SLB"],
  "096": ["BN", "BRN"], "100": ["BG", "BGR"], "104": ["MM", "MMR"], "108": ["BI", "BDI"], "112": ["BY", "BLR"],
  "116": ["KH", "KHM"], "120": ["CM", "CMR"], "124": ["CA", "CAN"], "140": ["CF", "CAF"], "144": ["LK", "LKA"],
  "148": ["TD", "TCD"], "152": ["CL", "CHL"], "156": ["CN", "CHN"], "158": ["TW", "TWN"], "170": ["CO", "COL"],
  "178": ["CG", "COG"], "180": ["CD", "COD"], "188": ["CR", "CRI"], "191": ["HR", "HRV"], "192": ["CU", "CUB"],
  "196": ["CY", "CYP"], "203": ["CZ", "CZE"], "204": ["BJ", "BEN"], "208": ["DK", "DNK"], "214": ["DO", "DOM"],
  "218": ["EC", "ECU"], "222": ["SV", "SLV"], "226": ["GQ", "GNQ"], "231": ["ET", "ETH"], "232": ["ER", "ERI"],
  "233": ["EE", "EST"], "238": ["FK", "FLK"], "242": ["FJ", "FJI"], "246": ["FI", "FIN"], "250": ["FR", "FRA"],
  "260": ["TF", "ATF"], "262": ["DJ", "DJI"], "266": ["GA", "GAB"], "268": ["GE", "GEO"], "270": ["GM", "GMB"],
  "275": ["PS", "PSE"], "276": ["DE", "DEU"], "288": ["GH", "GHA"], "300": ["GR", "GRC"], "304": ["GL", "GRL"],
  "320": ["GT", "GTM"], "324": ["GN", "GIN"], "328": ["GY", "GUY"], "332": ["HT", "HTI"], "340": ["HN", "HND"],
  "348": ["HU", "HUN"], "352": ["IS", "ISL"], "356": ["IN", "IND"], "360": ["ID", "IDN"], "364": ["IR", "IRN"],
  "368": ["IQ", "IRQ"], "372": ["IE", "IRL"], "376": ["IL", "ISR"], "380": ["IT", "ITA"], "384": ["CI", "CIV"],
  "388": ["JM", "JAM"], "392": ["JP", "JPN"], "398": ["KZ", "KAZ"], "400": ["JO", "JOR"], "404": ["KE", "KEN"],
  "408": ["KP", "PRK"], "410": ["KR", "KOR"], "414": ["KW", "KWT"], "417": ["KG", "KGZ"], "418": ["LA", "LAO"],
  "422": ["LB", "LBN"], "426": ["LS", "LSO"], "428": ["LV", "LVA"], "430": ["LR", "LBR"], "434": ["LY", "LBY"],
  "440": ["LT", "LTU"], "442": ["LU", "LUX"], "450": ["MG", "MDG"], "454": ["MW", "MWI"], "458": ["MY", "MYS"],
  "466": ["ML", "MLI"], "478": ["MR", "MRT"], "484": ["MX", "MEX"], "496": ["MN", "MNG"], "498": ["MD", "MDA"],
  "499": ["ME", "MNE"], "504": ["MA", "MAR"], "508": ["MZ", "MOZ"], "512": ["OM", "OMN"], "516": ["NA", "NAM"],
  "524": ["NP", "NPL"], "528": ["NL", "NLD"], "540": ["NC", "NCL"], "548": ["VU", "VUT"], "554": ["NZ", "NZL"],
  "558": ["NI", "NIC"], "562": ["NE", "NER"], "566": ["NG", "NGA"], "578": ["NO", "NOR"], "586": ["PK", "PAK"],
  "591": ["PA", "PAN"], "598": ["PG", "PNG"], "600": ["PY", "PRY"], "604": ["PE", "PER"], "608": ["PH", "PHL"],
  "616": ["PL", "POL"], "620": ["PT", "PRT"], "624": ["GW", "GNB"], "626": ["TL", "TLS"], "630": ["PR", "PRI"],
  "634": ["QA", "QAT"], "642": ["RO", "ROU"], "643": ["RU", "RUS"], "646": ["RW", "RWA"], "682": ["SA", "SAU"],
  "686": ["SN", "SEN"], "688": ["RS", "SRB"], "694": ["SL", "SLE"], "703": ["SK", "SVK"], "704": ["VN", "VNM"],
  "705": ["SI", "SVN"], "706": ["SO", "SOM"], "710": ["ZA", "ZAF"], "716": ["ZW", "ZWE"], "724": ["ES", "ESP"],
  "728": ["SS", "SSD"], "729": ["SD", "SDN"], "732": ["EH", "ESH"], "740": ["SR", "SUR"], "748": ["SZ", "SWZ"],
  "752": ["SE", "SWE"], "756": ["CH", "CHE"], "760": ["SY", "SYR"], "762": ["TJ", "TJK"], "764": ["TH", "THA"],
  "768": ["TG", "TGO"], "780": ["TT", "TTO"], "784": ["AE", "ARE"], "788": ["TN", "TUN"], "792": ["TR", "TUR"],
  "795": ["TM", "TKM"], "800": ["UG", "UGA"], "804": ["UA", "UKR"], "807": ["MK", "MKD"], "818": ["EG", "EGY"],
  "826": ["GB", "GBR"], "834": ["TZ", "TZA"], "840": ["US", "USA"], "854": ["BF", "BFA"], "858": ["UY", "URY"],
  "860": ["UZ", "UZB"], "862": ["VE", "VEN"], "887": ["YE", "YEM"], "894": ["ZM", "ZMB"],
};

/* Shapes the atlas carries without a numeric code. */
const UNCODED: Record<string, [string | null, string | null]> = {
  Kosovo: ["XK", "XKX"],
  "N. Cyprus": [null, null],
  Somaliland: [null, null],
};

interface Topology {
  type: "Topology";
  transform?: { scale: [number, number]; translate: [number, number] };
  arcs: number[][][];
  objects: Record<string, { type: string; geometries: TopoGeometry[] }>;
}

interface TopoGeometry {
  type: "Polygon" | "MultiPolygon" | string;
  id?: string;
  properties?: { name?: string };
  arcs?: number[][] | number[][][];
}

/** Decode delta-quantised arcs into absolute [lon, lat] points. */
function decodeArcs(topo: Topology): LonLat[][] {
  const t = topo.transform;
  return topo.arcs.map((arc) => {
    let x = 0;
    let y = 0;
    return arc.map((p) => {
      if (t) {
        x += p[0];
        y += p[1];
        return [x * t.scale[0] + t.translate[0], y * t.scale[1] + t.translate[1]] as LonLat;
      }
      return [p[0], p[1]] as LonLat;
    });
  });
}

function ringFrom(arcIdx: number[], arcs: LonLat[][]): LonLat[] {
  const ring: LonLat[] = [];
  arcIdx.forEach((a, k) => {
    const pts = a >= 0 ? arcs[a] : (arcs[~a] ?? []).slice().reverse();
    if (!pts) return;
    /* consecutive arcs share their joint point — skip the duplicate */
    ring.push(...(k === 0 ? pts : pts.slice(1)));
  });
  return ring;
}

/** Decode a TopoJSON object into countries (exported for tests). */
export function decodeCountries(topo: Topology, objectName = "countries"): Country[] {
  const arcs = decodeArcs(topo);
  const obj = topo.objects[objectName];
  if (!obj) return [];
  const out: Country[] = [];
  for (const g of obj.geometries) {
    const name = g.properties?.name ?? "";
    let polygons: LonLat[][][] = [];
    if (g.type === "Polygon") {
      polygons = [(g.arcs as number[][]).map((r) => ringFrom(r, arcs))];
    } else if (g.type === "MultiPolygon") {
      polygons = (g.arcs as number[][][]).map((poly) => poly.map((r) => ringFrom(r, arcs)));
    } else continue;
    const numeric = g.id && /^\d{3}$/.test(g.id) ? g.id : null;
    const codes = numeric ? ISO[numeric] : undefined;
    const uncoded = UNCODED[name];
    out.push({
      numeric,
      iso2: codes?.[0] ?? uncoded?.[0] ?? null,
      iso3: codes?.[1] ?? uncoded?.[1] ?? null,
      name,
      polygons,
    });
  }
  return out;
}

let cache: Country[] | null = null;

/** All countries of the vendored atlas (decoded once). */
export function worldCountries(): Country[] {
  if (!cache) cache = decodeCountries(atlas as unknown as Topology);
  return cache;
}

/** The join key of a country for a given key kind (upper-case codes). */
export function countryKey(c: Country, kind: CountryKeyKind): string | null {
  switch (kind) {
    case "iso2":
      return c.iso2;
    case "iso3":
      return c.iso3;
    case "numeric":
      return c.numeric;
    case "name":
      return c.name;
    default:
      return null;
  }
}

/** Normalise a caller's key ("us", "840", 840) to the atlas form. */
export function normalizeCountryKey(raw: string | number, kind: CountryKeyKind): string {
  if (kind === "numeric") return String(raw).padStart(3, "0");
  if (kind === "name") return String(raw).trim();
  return String(raw).trim().toUpperCase();
}

export type ProjectionKind = "naturalEarth" | "equirectangular";

/** Raw projection in radians → unit plane (Natural Earth I polynomial, Šavrič et al. 2011). */
export function projectRaw(lon: number, lat: number, kind: ProjectionKind): [number, number] {
  const lambda = (lon * Math.PI) / 180;
  const phi = (Math.max(-89.9, Math.min(89.9, lat)) * Math.PI) / 180;
  if (kind === "equirectangular") return [lambda, -phi];
  const phi2 = phi * phi;
  const phi4 = phi2 * phi2;
  const x = lambda * (0.8707 - 0.131979 * phi2 + phi4 * (-0.013791 + phi4 * (0.003971 * phi2 - 0.001529 * phi4)));
  const y = phi * (1.007226 + phi2 * (0.015085 + phi4 * (-0.044475 + 0.028874 * phi2 - 0.005916 * phi4)));
  return [x, -y];
}

export interface Projection {
  kind: ProjectionKind;
  scale: number;
  tx: number;
  ty: number;
  project: (lon: number, lat: number) => [number, number];
  /** Canvas pixel → [lon, lat] in degrees (inverse of `project`; latitude clamped to ±89.9). */
  unproject: (x: number, y: number) => [number, number];
}

/**
 * Numerical inverse of a projection: Gauss–Newton on the pixel error with a finite-difference
 * Jacobian. Converges in a few steps for the smooth projections used here; a degenerate
 * Jacobian returns the last estimate.
 */
export function invertProjection(
  project: (lon: number, lat: number) => [number, number],
  x: number,
  y: number,
): [number, number] {
  let lon = 0;
  let lat = 0;
  const h = 1e-4;
  for (let i = 0; i < 60; i++) {
    const [px, py] = project(lon, lat);
    const fx = px - x;
    const fy = py - y;
    if (Math.abs(fx) + Math.abs(fy) < 1e-7) break;
    const [ax, ay] = project(lon + h, lat);
    const [bx, by] = project(lon, lat + h);
    const j11 = (ax - px) / h;
    const j21 = (ay - py) / h;
    const j12 = (bx - px) / h;
    const j22 = (by - py) / h;
    const det = j11 * j22 - j12 * j21;
    if (!Number.isFinite(det) || Math.abs(det) < 1e-12) break;
    lon += (-fx * j22 + fy * j12) / det;
    lat += (j21 * fx - j11 * fy) / det;
    lat = Math.max(-89.9, Math.min(89.9, lat));
  }
  const wrapped = ((((lon + 180) % 360) + 360) % 360) - 180;
  return [wrapped, lat];
}

/**
 * Fit the whole world (lat −58..84 without Antarctica, −90..84 with it) into
 * a box, then apply a user zoom (k ≥ 1) and pan (px) on top.
 */
export function fitWorld(
  width: number,
  height: number,
  kind: ProjectionKind = "naturalEarth",
  opts: { antarctica?: boolean; zoom?: number; panX?: number; panY?: number; pad?: number } = {},
): Projection {
  const pad = opts.pad ?? 8;
  const south = opts.antarctica ? -89 : -58;
  const [x0] = projectRaw(-180, 0, kind);
  const [x1] = projectRaw(180, 0, kind);
  const [, yTop] = projectRaw(0, 84, kind);
  const [, yBottom] = projectRaw(0, south, kind);
  const w = x1 - x0;
  const h = yBottom - yTop;
  const base = Math.min((width - 2 * pad) / w, (height - 2 * pad) / h);
  const k = Math.max(1, opts.zoom ?? 1);
  const scale = base * k;
  const cx = width / 2 + (opts.panX ?? 0);
  const cy = height / 2 + (opts.panY ?? 0);
  const midY = (yTop + yBottom) / 2;
  const tx = cx;
  const ty = cy - midY * scale;
  return {
    kind,
    scale,
    tx,
    ty,
    project: (lon, lat) => {
      const [px, py] = projectRaw(lon, lat, kind);
      return [tx + px * scale, ty + py * scale];
    },
    unproject: (x, y) => {
      const project = (lo: number, la: number): [number, number] => {
        const [px, py] = projectRaw(lo, la, kind);
        return [tx + px * scale, ty + py * scale];
      };
      return invertProjection(project, x, y);
    },
  };
}

/**
 * Unwrap a ring that crosses the antimeridian so consecutive points never
 * jump by more than 180° of longitude. Returns the ring and the offsets
 * (0, and ±360 when it spills) it must also be drawn at.
 */
export function unwrapRing(ring: LonLat[]): { ring: LonLat[]; offsets: number[] } {
  if (ring.length === 0) return { ring, offsets: [0] };
  const out: LonLat[] = [ring[0]];
  let shift = 0;
  let minLon = ring[0][0];
  let maxLon = ring[0][0];
  for (let i = 1; i < ring.length; i++) {
    const prev = ring[i - 1][0];
    const cur = ring[i][0];
    if (cur - prev > 180) shift -= 360;
    else if (prev - cur > 180) shift += 360;
    const lon = cur + shift;
    out.push([lon, ring[i][1]]);
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
  }
  const offsets = [0];
  if (maxLon > 180) offsets.push(-360);
  if (minLon < -180) offsets.push(360);
  return { ring: out, offsets };
}

/** Rough centroid of a country's largest polygon (for labels / fallbacks). */
export function countryCentroid(c: Country): LonLat | null {
  let best: LonLat[] | null = null;
  let bestArea = -1;
  for (const poly of c.polygons) {
    const ring = poly[0];
    if (!ring || ring.length < 3) continue;
    let area = 0;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      area += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
    }
    if (Math.abs(area) > bestArea) {
      bestArea = Math.abs(area);
      best = ring;
    }
  }
  if (!best) return null;
  let sx = 0;
  let sy = 0;
  for (const p of best) {
    sx += p[0];
    sy += p[1];
  }
  return [sx / best.length, sy / best.length];
}
