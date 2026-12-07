/**
 * 台北路名大考驗：預先處理資料。
 *
 *   npm run build-data            # 用快取（.cache/）的原始資料重新處理
 *   npm run build-data -- --refresh  # 重新從 Overpass 下載道路資料
 *
 * 輸出：
 *   public/data/map.topo.json   道路（每個「路名＋段」的一個連通段落是一個 feature）＋ 41 區區界
 *   public/data/roads-index.json  題庫索引：id、正式名稱、所屬區、基底路名、段號
 *   data/stats.txt                 統計（每區題數、總題數、排除數）
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { feature as topoFeature } from 'topojson-client';
import { topology } from 'topojson-server';
import { fetch as ufetch, EnvHttpProxyAgent, type Dispatcher } from 'undici';
import type { Feature, FeatureCollection, MultiPolygon, Polygon, MultiLineString } from 'geojson';
import { displayName, nameKey, splitSegment } from '../src/names';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CACHE = path.join(ROOT, '.cache');
const OUT = path.join(ROOT, 'public', 'data');
const REFRESH = process.argv.includes('--refresh');

const ATLAS_URL = 'https://cdn.jsdelivr.net/npm/taiwan-atlas@2021.9.20/towns-10t.json';
/** 內政部戶政司「全國路名資料」（各區門牌上出現的路名），用來校對 OSM */
const MOI_ROADS_URL = (year: number, page: number) => `https://www.ris.gov.tw/rs-opendata/api/v1/datastore/ODRP049/${year}?page=${page}`;
const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
];

/** 下載的道路類型（含之後會被排除的，為了統計排除數） */
const FETCH_TYPES = [
  'motorway', 'motorway_link', 'trunk', 'trunk_link', 'primary', 'primary_link',
  'secondary', 'secondary_link', 'tertiary', 'tertiary_link', 'unclassified',
  'residential', 'living_street', 'pedestrian', 'road', 'service',
];
/** 會出題的道路類型 */
const QUIZ_TYPES = new Set([
  'trunk', 'primary', 'secondary', 'tertiary', 'unclassified', 'residential', 'living_street', 'pedestrian', 'road',
]);
const CLASS_RANK: Record<string, number> = { trunk: 3, primary: 3, secondary: 2, tertiary: 1 };

const CITY_ORDER = ['台北市', '新北市'];
/** 同名路段相距多遠以內視為同一條路（公尺）。各段算同一條路；隧道、橋梁排除後留下的缺口也要接得起來 */
const CLUSTER_TOL_M = Number(process.env.CLUSTER_TOL_M ?? 1000);
/** 簡化容許誤差（公尺） */
const SIMPLIFY_TOL_M = 3;
/** 一條路在某區要有多長（或占總長多少）才算「經過」該區 */
const DISTRICT_MIN_M = 150;
const DISTRICT_MIN_RATIO = 0.25;
/** 沿著區界走的路：離某區 40m 內、且官方路名資料說該區有這條路，就也算該區 */
const BOUNDARY_TOL_M = 40;
/** 短於這個長度的零碎小段，在有同名主路或官方沒有時丟掉 */
const FRAGMENT_M = 50;

// ---------------------------------------------------------------------------
// 網路

const dispatcher: Dispatcher | undefined =
  process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy
    ? new EnvHttpProxyAgent()
    : undefined;

async function httpGet(url: string): Promise<string> {
  const res = await ufetch(url, { dispatcher });
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  return res.text();
}

async function overpass(query: string, label: string): Promise<{ elements: any[] }> {
  let lastErr: unknown;
  for (let round = 0; round < 3; round++) {
    for (const ep of OVERPASS_ENDPOINTS) {
      try {
        process.stdout.write(`  ${label} ← ${new URL(ep).host} … `);
        const res = await ufetch(ep, {
          method: 'POST',
          dispatcher,
          headers: { 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'taipei-road-quiz-build/1.0' },
          body: 'data=' + encodeURIComponent(query),
          signal: AbortSignal.timeout(15 * 60 * 1000),
        });
        const text = await res.text();
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (!text.trimStart().startsWith('{')) throw new Error('回傳不是 JSON（伺服器忙碌）');
        const json = JSON.parse(text);
        if (typeof json.remark === 'string' && /error|timeout|out of memory/i.test(json.remark)) {
          throw new Error('Overpass remark: ' + json.remark.slice(0, 120));
        }
        console.log(`OK（${json.elements.length} 筆）`);
        return json;
      } catch (err) {
        lastErr = err;
        console.log(`失敗：${(err as Error).message}`);
      }
    }
    const wait = 20 * (round + 1);
    console.log(`  所有端點都失敗，${wait} 秒後重試…`);
    await new Promise((r) => setTimeout(r, wait * 1000));
  }
  throw lastErr;
}

async function cached<T>(file: string, make: () => Promise<T>, force = false): Promise<T> {
  const p = path.join(CACHE, file);
  if (!force && existsSync(p)) return JSON.parse(await readFile(p, 'utf8'));
  const v = await make();
  await mkdir(path.dirname(p), { recursive: true });
  await writeFile(p, JSON.stringify(v));
  return v;
}

async function fetchMoiRoads(): Promise<{ year: number; rows: { city: string; site_id: string; road: string }[] }> {
  const thisYear = new Date().getFullYear() - 1911;
  for (let year = thisYear; year >= thisYear - 4; year--) {
    try {
      const rows: { city: string; site_id: string; road: string }[] = [];
      for (let page = 1; ; page++) {
        const json = JSON.parse(await httpGet(MOI_ROADS_URL(year, page)));
        if (!Array.isArray(json.responseData)) throw new Error(json.responseMessage ?? '沒有資料');
        rows.push(...json.responseData);
        if (page >= Number(json.totalPage)) break;
      }
      console.log(`   內政部全國路名資料 ${year} 年：${rows.length} 筆`);
      return { year, rows };
    } catch (err) {
      console.log(`   內政部全國路名資料 ${year} 年：${(err as Error).message}`);
    }
  }
  throw new Error('下載不到內政部全國路名資料');
}

// ---------------------------------------------------------------------------
// 幾何工具（台北緯度的區域平面近似，誤差在這個範圍內可忽略）

const LAT0 = 25.05;
const KX = 111320 * Math.cos((LAT0 * Math.PI) / 180);
const KY = 110574;

type Coord = [number, number];

function segLen(a: Coord, b: Coord): number {
  return Math.hypot((b[0] - a[0]) * KX, (b[1] - a[1]) * KY);
}
function lineLen(cs: Coord[]): number {
  let s = 0;
  for (let i = 1; i < cs.length; i++) s += segLen(cs[i - 1], cs[i]);
  return s;
}

interface District {
  idx: number;
  name: string;
  city: string;
  code: string;
  rings: Float64Array[];
  bbox: [number, number, number, number];
  feature: Feature<Polygon | MultiPolygon>;
}

function pointInDistrict(d: District, x: number, y: number): boolean {
  const [minx, miny, maxx, maxy] = d.bbox;
  if (x < minx || x > maxx || y < miny || y > maxy) return false;
  let inside = false;
  for (const r of d.rings) {
    const n = r.length / 2;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const xi = r[i * 2], yi = r[i * 2 + 1], xj = r[j * 2], yj = r[j * 2 + 1];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
    }
  }
  return inside;
}

/** 沿線每 ~30m 取樣，回傳每個區分到的長度（-1 代表範圍外） */
function creditByDistrict(cs: Coord[], districts: District[]): Map<number, number> {
  const out = new Map<number, number>();
  let last: District | null = null;
  for (let i = 1; i < cs.length; i++) {
    const a = cs[i - 1], b = cs[i];
    const L = segLen(a, b);
    if (L === 0) continue;
    const n = Math.max(1, Math.ceil(L / 30));
    for (let k = 0; k < n; k++) {
      const t = (k + 0.5) / n;
      const x = a[0] + (b[0] - a[0]) * t, y = a[1] + (b[1] - a[1]) * t;
      let hit: District | null = null;
      if (last && pointInDistrict(last, x, y)) hit = last;
      else {
        for (const d of districts) {
          if (d !== last && pointInDistrict(d, x, y)) { hit = d; break; }
        }
      }
      last = hit ?? last;
      const key = hit ? hit.idx : -1;
      out.set(key, (out.get(key) ?? 0) + L / n);
    }
  }
  return out;
}

function distPointSeg(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function toXY(cs: Coord[]): Float64Array {
  const a = new Float64Array(cs.length * 2);
  cs.forEach((c, i) => { a[i * 2] = c[0] * KX; a[i * 2 + 1] = c[1] * KY; });
  return a;
}

function polyDist(a: Float64Array, b: Float64Array, stopBelow: number): number {
  let best = Infinity;
  const pass = (p: Float64Array, q: Float64Array) => {
    for (let i = 0; i < p.length; i += 2) {
      for (let j = 2; j < q.length; j += 2) {
        const d = distPointSeg(p[i], p[i + 1], q[j - 2], q[j - 1], q[j], q[j + 1]);
        if (d < best) { best = d; if (best <= stopBelow) return; }
      }
      if (q.length === 2) best = Math.min(best, Math.hypot(p[i] - q[0], p[i + 1] - q[1]));
    }
  };
  pass(a, b);
  if (best > stopBelow) pass(b, a);
  return best;
}

/** Douglas–Peucker（平面公尺） */
function simplify(cs: Coord[], tol: number): Coord[] {
  if (cs.length <= 2) return cs;
  const xy = toXY(cs);
  const keep = new Uint8Array(cs.length);
  keep[0] = keep[cs.length - 1] = 1;
  const stack: [number, number][] = [[0, cs.length - 1]];
  while (stack.length) {
    const [s, e] = stack.pop()!;
    let maxD = -1, idx = -1;
    for (let i = s + 1; i < e; i++) {
      const d = distPointSeg(xy[i * 2], xy[i * 2 + 1], xy[s * 2], xy[s * 2 + 1], xy[e * 2], xy[e * 2 + 1]);
      if (d > maxD) { maxD = d; idx = i; }
    }
    if (maxD > tol && idx > 0) {
      keep[idx] = 1;
      stack.push([s, idx], [idx, e]);
    }
  }
  return cs.filter((_, i) => keep[i]);
}

/** 把端點相接的線段接成較長的線，減少重複座標 */
function mergeLines(lines: Coord[][]): Coord[][] {
  const key = (c: Coord) => c[0].toFixed(7) + ',' + c[1].toFixed(7);
  const ends = new Map<string, number[]>();
  lines.forEach((l, i) => {
    for (const k of [key(l[0]), key(l[l.length - 1])]) {
      const arr = ends.get(k) ?? [];
      arr.push(i);
      ends.set(k, arr);
    }
  });
  const used = new Uint8Array(lines.length);
  const take = (k: string): Coord[] | null => {
    for (const i of ends.get(k) ?? []) {
      if (used[i]) continue;
      used[i] = 1;
      const l = lines[i];
      return key(l[0]) === k ? l.slice() : l.slice().reverse();
    }
    return null;
  };
  const out: Coord[][] = [];
  for (let i = 0; i < lines.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    let cur = lines[i].slice();
    for (;;) {
      const nx = take(key(cur[cur.length - 1]));
      if (!nx) break;
      cur = cur.concat(nx.slice(1));
    }
    for (;;) {
      const pv = take(key(cur[0]));
      if (!pv) break;
      cur = pv.reverse().concat(cur.slice(1));
    }
    out.push(cur);
  }
  return out;
}

/** 路上至少兩個點（或兩成的點）往四周 tol 公尺內碰得到該區 */
function nearDistrict(lines: Coord[][], d: District, tol: number): boolean {
  const dx = tol / KX, dy = tol / KY;
  const [minx, miny, maxx, maxy] = d.bbox;
  let hits = 0, total = 0;
  for (const line of lines) for (const [x, y] of line) {
    total++;
    if (x < minx - dx || x > maxx + dx || y < miny - dy || y > maxy + dy) continue;
    if (pointInDistrict(d, x, y) || pointInDistrict(d, x + dx, y) || pointInDistrict(d, x - dx, y) ||
      pointInDistrict(d, x, y + dy) || pointInDistrict(d, x, y - dy)) hits++;
  }
  return hits >= 2 || (total > 0 && hits / total >= 0.2);
}

class UnionFind {
  p: Int32Array;
  constructor(n: number) { this.p = new Int32Array(n).map((_, i) => i); }
  find(i: number): number { while (this.p[i] !== i) { this.p[i] = this.p[this.p[i]]; i = this.p[i]; } return i; }
  union(a: number, b: number) { const ra = this.find(a), rb = this.find(b); if (ra !== rb) this.p[ra] = rb; }
}

// ---------------------------------------------------------------------------
// 規則

interface Overrides {
  renameWays: Record<string, string>;
  renameNames: Record<string, string>;
  excludeWays: number[];
  excludeNames: string[];
  includeNames: string[];
  aliases: Record<string, string[]>;
  districtFix: Record<string, { add?: string[]; remove?: string[] }>;
}

function excludeReason(name: string, hw: string): string | null {
  if (/[巷弄衖衕]/.test(name)) return '名稱含巷／弄';
  if (hw === 'motorway' || /高速公路|國道(?!路)/.test(name)) return '國道';
  if (/_link$/.test(hw) || /匝道|交流道/.test(name)) return '匝道';
  if (/快速道路|快速公路|高架/.test(name)) return '快速道路／高架';
  if (/引道/.test(name)) return '引道';
  if (/橋$/.test(name)) return '橋梁本體（以「橋」結尾）';
  if (/隧道|地下道/.test(name)) return '隧道／地下道';
  // 名稱先檢查：service 路段救回時，名字本身仍然必須是路／街／大道
  if (!/(路|街|大道)$/.test(splitSegment(name).base)) return '不是路／街／大道（步道、廣場、聚落名等）';
  if (!QUIZ_TYPES.has(hw)) return `非一般道路類型（${hw}）`;
  return null;
}

// ---------------------------------------------------------------------------

interface WayRec {
  id: number;
  name: string; // 顯示名稱
  key: string;
  hw: string;
  en?: string;
  coords: Coord[];
  len: number;
  credit: Map<number, number>;
}

async function main() {
  const t0 = Date.now();
  const overrides: Overrides = JSON.parse(await readFile(path.join(ROOT, 'data', 'overrides.json'), 'utf8'));

  // 1. 區界 -----------------------------------------------------------------
  console.log('1. 區界（taiwan-atlas towns-10t，內政部鄉鎮市區界線）');
  const atlas = await cached('towns-10t.json', async () => JSON.parse(await httpGet(ATLAS_URL)));
  const towns = topoFeature(atlas, atlas.objects.towns) as unknown as FeatureCollection<Polygon | MultiPolygon>;
  const districts: District[] = [];
  for (const f of towns.features) {
    const p = f.properties as Record<string, string>;
    const city = p.COUNTYNAME.replace('臺', '台');
    if (!CITY_ORDER.includes(city)) continue;
    const polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates;
    const rings: Float64Array[] = [];
    let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
    for (const poly of polys) for (const ring of poly) {
      const r = new Float64Array(ring.length * 2);
      ring.forEach(([x, y], i) => {
        r[i * 2] = x; r[i * 2 + 1] = y;
        minx = Math.min(minx, x); miny = Math.min(miny, y); maxx = Math.max(maxx, x); maxy = Math.max(maxy, y);
      });
      rings.push(r);
    }
    districts.push({ idx: 0, name: p.TOWNNAME, city, code: p.TOWNCODE, rings, bbox: [minx, miny, maxx, maxy], feature: f });
  }
  districts.sort((a, b) => CITY_ORDER.indexOf(a.city) - CITY_ORDER.indexOf(b.city) || a.code.localeCompare(b.code));
  districts.forEach((d, i) => (d.idx = i));
  const byCity = CITY_ORDER.map((c) => districts.filter((d) => d.city === c).length);
  console.log(`   台北市 ${byCity[0]} 區、新北市 ${byCity[1]} 區，共 ${districts.length} 區`);
  if (districts.length !== 41) throw new Error('區數不是 41，請檢查區界資料');
  // 官方路名：區名 → 基底路名 key 集合
  const moi = await cached('moi-roads.json', fetchMoiRoads, REFRESH);
  const official = new Map<string, Set<string>>();
  for (const r of moi.rows) {
    const city = r.city.replace('臺', '台');
    if (!CITY_ORDER.includes(city)) continue;
    const d = r.site_id.slice(r.city.length);
    const set = official.get(d) ?? new Set<string>();
    set.add(nameKey(splitSegment(displayName(r.road)).base));
    official.set(d, set);
  }
  const officialHas = (d: string, baseKey: string) => official.get(d)?.has(baseKey) ?? false;
  const officialAll = new Set([...official.values()].flatMap((s) => [...s]));
  const W = Math.min(...districts.map((d) => d.bbox[0])), S = Math.min(...districts.map((d) => d.bbox[1]));
  const E = Math.max(...districts.map((d) => d.bbox[2])), N = Math.max(...districts.map((d) => d.bbox[3]));

  // 2. 道路 -----------------------------------------------------------------
  console.log('2. 道路（OpenStreetMap / Overpass API）' + (REFRESH ? '：重新下載' : '：使用快取（加 --refresh 重新下載）'));
  const COLS = 3, ROWS = 3;
  const rawWays = new Map<number, any>();
  const unnamedIds = new Map<number, Coord>();
  let unnamedComplete = true;
  for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) {
    const s = S + ((N - S) * r) / ROWS, n = S + ((N - S) * (r + 1)) / ROWS;
    const w = W + ((E - W) * c) / COLS, e = W + ((E - W) * (c + 1)) / COLS;
    const bb = `${s.toFixed(5)},${w.toFixed(5)},${n.toFixed(5)},${e.toFixed(5)}`;
    const tag = `tile-${r}-${c}`;
    const named = await cached(`overpass/${tag}-named.json`, () => overpass(
      `[out:json][timeout:900][bbox:${bb}];way["highway"~"^(${FETCH_TYPES.join('|')})$"]["name"];out tags geom;`,
      `${tag} 有名字的路`), REFRESH);
    for (const el of named.elements) if (el.type === 'way') rawWays.set(el.id, el);
    try {
      const unnamed = await cached(`overpass/${tag}-unnamed.json`, () => overpass(
        `[out:json][timeout:600][bbox:${bb}];way["highway"~"^(${[...QUIZ_TYPES].join('|')})$"][!"name"];out ids center;`,
        `${tag} 沒名字的路`), REFRESH);
      for (const el of unnamed.elements) if (el.center) unnamedIds.set(el.id, [el.center.lon, el.center.lat]);
    } catch {
      console.log(`   （${tag} 沒名字的路統計下載失敗，略過）`);
      unnamedComplete = false;
    }
  }
  console.log(`   下載到 ${rawWays.size} 條有名字的 way`);

  // 3. 逐條 way：改名、排除、算所屬區 ----------------------------------------
  console.log('3. 套用規則與 overrides.json');
  const excludeWays = new Set(overrides.excludeWays.map(Number));
  const excludeNames = new Set(overrides.excludeNames.map(nameKey));
  const includeNames = new Set(overrides.includeNames.map(nameKey));
  const renameNames = new Map(Object.entries(overrides.renameNames).map(([k, v]) => [nameKey(k), v]));
  const excluded = new Map<string, { ways: number; names: Set<string> }>();
  const addExcluded = (reason: string, name: string) => {
    const e = excluded.get(reason) ?? { ways: 0, names: new Set<string>() };
    e.ways++; e.names.add(name);
    excluded.set(reason, e);
  };
  let outOfArea = 0, multiValue = 0, renamedByOverride = 0, serviceRescued = 0, boundaryAdded = 0, sameDistrictMerged = 0;
  let svcDropped = 0, fragDropped = 0;
  const outsideSample: Coord[] = [];
  const kept: WayRec[] = [];
  for (const el of rawWays.values()) {
    const coords: Coord[] = (el.geometry ?? []).filter(Boolean).map((g: any) => [g.lon, g.lat] as Coord);
    if (coords.length < 2) continue;
    const len = lineLen(coords);
    const credit = creditByDistrict(coords, districts);
    const outside = credit.get(-1) ?? 0;
    if (len === 0 || outside / len > 0.5) {
      outOfArea++;
      outsideSample.push(coords[Math.floor(coords.length / 2)]);
      continue;
    }

    // 「松山路 (單號)」「新明路（平面車道）」這類括號註記拿掉
    let raw: string = el.tags.name.replace(/[(（][^)）]*[)）]/g, '').trim();
    if (/[;／/]/.test(raw)) { multiValue++; raw = raw.split(/[;／/]/)[0].trim(); }
    if (!displayName(raw)) { addExcluded('名稱只有括號註記', el.tags.name); continue; }
    if (overrides.renameWays[String(el.id)] !== undefined) { raw = overrides.renameWays[String(el.id)]; renamedByOverride++; }
    else if (renameNames.has(nameKey(raw))) { raw = renameNames.get(nameKey(raw))!; renamedByOverride++; }
    const name = displayName(raw);
    const key = nameKey(raw);
    const hw: string = el.tags.highway;

    if (!name) { addExcluded('overrides 改名為空', el.tags.name); continue; }
    if (excludeWays.has(el.id)) { addExcluded('overrides 排除 way', name); continue; }
    if (excludeNames.has(key) || excludeNames.has(nameKey(splitSegment(name).base))) { addExcluded('overrides 排除路名', name); continue; }
    let reason = includeNames.has(key) ? null : excludeReason(name, hw);
    // OSM 把一些真的街道標成 service；官方路名資料說這區有這條路，就收錄
    if (reason && hw === 'service' && reason.startsWith('非一般道路類型')) {
      let major = -1, ml = -1;
      for (const [d, l] of credit) if (d >= 0 && l > ml) { major = d; ml = l; }
      if (major >= 0 && officialHas(districts[major].name, nameKey(splitSegment(name).base))) {
        reason = null;
        serviceRescued++;
      }
    }
    // 「產業道路」「聯外道路」「無名道路」「A1道路」這類以「道路」結尾的多半是泛稱，
    // 官方路名資料沒有就不收（弘道路、大道路這種正式路名官方有，不受影響）
    if (!reason && !includeNames.has(key)) {
      const bk = nameKey(splitSegment(name).base);
      if (/道路$/.test(bk) && !officialAll.has(bk)) reason = '道路泛稱（產業道路、聯外道路、無名道路等，官方路名資料沒有）';
    }
    if (reason) { addExcluded(reason, name); continue; }
    kept.push({ id: el.id, name, key, hw, en: el.tags['name:en'], coords, len, credit });
  }
  let unnamedInArea = 0;
  for (const [, c] of unnamedIds) {
    if (districts.some((d) => pointInDistrict(d, c[0], c[1]))) unnamedInArea++;
  }

  // 4. 同名分組 → 依空間連通拆成獨立的路 --------------------------------------
  // 一條路的各段（中山北路一段～七段）合成一題；不同地方的同名路是不同的題目
  console.log('4. 同名路段合併（各段合成一條路；相距 ' + CLUSTER_TOL_M + 'm 內視為同一條路）');
  const groups = new Map<string, WayRec[]>();
  for (const w of kept) {
    const bk = nameKey(splitSegment(w.name).base);
    const g = groups.get(bk) ?? [];
    g.push(w);
    groups.set(bk, g);
  }
  interface Road {
    /** 路名（不含段） */
    name: string; key: string;
    /** 有哪幾段（沒分段的路是空陣列） */
    segs: number[];
    en?: string; cls: number;
    districts: string[]; lines: Coord[][]; len: number; cx: number; cy: number;
    /** 整段都是 OSM 的 service 路段（靠官方路名救回來的） */
    svc: boolean;
  }
  const roads: Road[] = [];
  const mode = <T>(arr: (T | undefined)[]): T | undefined => {
    const m = new Map<T, number>();
    for (const v of arr) if (v !== undefined) m.set(v, (m.get(v) ?? 0) + 1);
    let best: T | undefined, bc = 0;
    for (const [v, c] of m) if (c > bc) { best = v; bc = c; }
    return best;
  };
  for (const [key, ways] of groups) {
    const xy = ways.map((w) => toXY(w.coords));
    const bb = xy.map((a) => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i < a.length; i += 2) { x0 = Math.min(x0, a[i]); x1 = Math.max(x1, a[i]); y0 = Math.min(y0, a[i + 1]); y1 = Math.max(y1, a[i + 1]); }
      return [x0 - CLUSTER_TOL_M, y0 - CLUSTER_TOL_M, x1 + CLUSTER_TOL_M, y1 + CLUSTER_TOL_M];
    });
    const uf = new UnionFind(ways.length);
    for (let i = 0; i < ways.length; i++) for (let j = i + 1; j < ways.length; j++) {
      if (uf.find(i) === uf.find(j)) continue;
      const a = bb[i], b = bb[j];
      if (a[0] > b[2] - CLUSTER_TOL_M || b[0] > a[2] - CLUSTER_TOL_M || a[1] > b[3] - CLUSTER_TOL_M || b[1] > a[3] - CLUSTER_TOL_M) continue;
      if (polyDist(xy[i], xy[j], CLUSTER_TOL_M) <= CLUSTER_TOL_M) uf.union(i, j);
    }
    const clusters = new Map<number, WayRec[]>();
    ways.forEach((w, i) => {
      const r = uf.find(i);
      const arr = clusters.get(r) ?? [];
      arr.push(w);
      clusters.set(r, arr);
    });
    // 每個群組先算所屬區
    const districtsOf = (cws: WayRec[]) => {
      const credit = new Map<number, number>();
      let total = 0;
      for (const w of cws) for (const [d, l] of w.credit) {
        if (d < 0) continue;
        credit.set(d, (credit.get(d) ?? 0) + l);
        total += l;
      }
      let best = -1, bestL = -1;
      for (const [d, l] of credit) if (l > bestL) { best = d; bestL = l; }
      const ds = [...credit].filter(([d, l]) => d === best || l >= DISTRICT_MIN_M || l >= DISTRICT_MIN_RATIO * total)
        .map(([d]) => districts[d].name);
      // 沿著區界的路：官方資料說隔壁區也有這條路、而且路離該區很近，就也算進去
      for (const d of districts) {
        if (ds.includes(d.name) || !officialHas(d.name, key)) continue;
        if (nearDistrict(cws.map((w) => w.coords), d, BOUNDARY_TOL_M)) { ds.push(d.name); boundaryAdded++; }
      }
      return { ds, total };
    };
    let protos = [...clusters.values()].map((cws) => ({ cws, ...districtsOf(cws), svc: cws.every((w) => w.hw === 'service') }));
    // 合併前先丟掉兩種雜訊，免得把遠處的停車場、殘段併進主路：
    // 只有 service 路段、同區已有同名主路的（停車場、側車道）；不到 50 公尺、同區有更長同名路的殘段
    const shares = (a: { ds: string[] }, b: { ds: string[] }) => a.ds.some((d) => b.ds.includes(d));
    protos = protos.filter((p) => {
      if (p.svc && protos.some((o) => o !== p && !o.svc && shares(o, p))) { svcDropped++; return false; }
      if (p.total < FRAGMENT_M && protos.some((o) => o !== p && o.total > p.total && shares(o, p))) { fragDropped++; return false; }
      return true;
    });
    // 同一區裡不會有兩條同名的路（門牌規則），所以同名、又經過同一區的群組算同一條路
    // （例如隧道、高架排除後被切成好幾塊的公路）
    const pu = new UnionFind(protos.length);
    for (let i = 0; i < protos.length; i++) for (let j = i + 1; j < protos.length; j++) {
      if (protos[i].ds.some((d) => protos[j].ds.includes(d))) pu.union(i, j);
    }
    const merged = new Map<number, typeof protos>();
    protos.forEach((p, i) => {
      const r = pu.find(i);
      merged.set(r, [...(merged.get(r) ?? []), p]);
    });
    if (merged.size < protos.length) sameDistrictMerged += protos.length - merged.size;
    for (const ps of merged.values()) {
      const cws = ps.flatMap((p) => p.cws);
      const name = mode(cws.map((w) => splitSegment(w.name).base))!;
      const segs = [...new Set(cws.map((w) => splitSegment(w.name).seg).filter((v): v is number => v !== null))].sort((a, b) => a - b);
      const dset = new Set(ps.flatMap((p) => p.ds));
      const ds = districts.map((d) => d.name).filter((n) => dset.has(n));
      const total = ps.reduce((n, p) => n + p.total, 0);
      const lines = mergeLines(cws.map((w) => w.coords)).map((l) => simplify(l, SIMPLIFY_TOL_M));
      let cx = 0, cy = 0, n = 0;
      for (const l of lines) for (const c of l) { cx += c[0]; cy += c[1]; n++; }
      roads.push({
        name, key, segs, en: mode(cws.map((w) => w.en)), districts: ds, lines, len: total,
        cls: Math.max(...cws.map((w) => CLASS_RANK[w.hw] ?? 0)), cx: cx / n, cy: cy / n,
        svc: cws.every((w) => w.hw === 'service'),
      });
    }
  }

  // 不到 50 公尺、官方資料這區也沒有這條路的零碎小段，多半是 OSM 標錯，出題也看不到，丟掉
  for (let i = roads.length - 1; i >= 0; i--) {
    const r = roads[i];
    if (r.len < FRAGMENT_M && !r.districts.some((d) => officialHas(d, r.key))) { roads.splice(i, 1); fragDropped++; }
  }

  // overrides：districtFix
  for (const [nm, fix] of Object.entries(overrides.districtFix)) {
    const k = splitSegment(nameKey(nm)).base;
    for (const r of roads) if (r.key === k) {
      const s = new Set(r.districts);
      fix.add?.forEach((d) => s.add(d));
      fix.remove?.forEach((d) => s.delete(d));
      r.districts = districts.map((d) => d.name).filter((d) => s.has(d));
    }
  }

  // 穩定排序：名稱 → 位置，讓 id 在資料沒變時保持一致
  roads.sort((a, b) => a.key.localeCompare(b.key, 'zh-Hant') || a.cx - b.cx || a.cy - b.cy);

  // 5. 輸出 -----------------------------------------------------------------
  console.log('5. 輸出');
  await mkdir(OUT, { recursive: true });
  const round = (v: number) => Math.round(v * 1e6) / 1e6;
  const roadFC: FeatureCollection<MultiLineString> = {
    type: 'FeatureCollection',
    features: roads.map((r, i) => ({
      type: 'Feature',
      id: i + 1,
      properties: { c: r.cls },
      geometry: { type: 'MultiLineString', coordinates: r.lines.map((l) => l.map(([x, y]) => [round(x), round(y)])) },
    })),
  };
  const districtFC: FeatureCollection = {
    type: 'FeatureCollection',
    features: districts.map((d) => ({ type: 'Feature', id: d.idx, properties: { n: d.name }, geometry: d.feature.geometry })),
  };
  const topo = topology({ roads: roadFC, districts: districtFC } as any, 1e5);
  await writeFile(path.join(OUT, 'map.topo.json'), JSON.stringify(topo));

  const aliases: Record<string, string> = {};
  for (const [canon, alts] of Object.entries(overrides.aliases)) for (const a of alts) aliases[nameKey(a)] = displayName(canon);
  const index = {
    version: new Date().toISOString().slice(0, 10) + '-' + roads.length,
    source: `道路：OpenStreetMap contributors (ODbL)；區界：內政部國土測繪中心（taiwan-atlas）；路名校對：內政部戶政司全國路名資料（${moi.year} 年）`,
    districts: districts.map((d) => ({
      name: d.name, city: d.city, code: d.code,
      bbox: d.bbox.map((v) => Math.round(v * 1e5) / 1e5),
    })),
    roads: roads.map((r, i) => ({
      id: i + 1, name: r.name, districts: r.districts,
      ...(r.segs.length ? { segs: r.segs } : {}),
      ...(r.en ? { en: r.en } : {}), cls: r.cls, len: Math.round(r.len),
    })),
    aliases,
  };
  await writeFile(path.join(OUT, 'roads-index.json'), JSON.stringify(index));

  // 6. 統計 -----------------------------------------------------------------
  const sizeTopo = Buffer.byteLength(JSON.stringify(topo));
  const sizeIdx = Buffer.byteLength(JSON.stringify(index));
  const lines: string[] = [];
  const log = (s = '') => { lines.push(s); console.log(s); };
  const pad = (s: string | number, n: number) => String(s).padStart(n);
  log('');
  log('================ 統計 ================');
  log(`資料日期：${new Date().toISOString().slice(0, 10)}（Overpass 快取：${path.relative(ROOT, CACHE)}/overpass）`);
  log('');
  log('每區題數（一條路的各段合成一題；跨區的路在每個經過的區都算一次）：');
  for (const city of CITY_ORDER) {
    const ds = districts.filter((d) => d.city === city);
    const cityRoads = roads.filter((r) => r.districts.some((n) => ds.some((d) => d.name === n)));
    log(`【${city}】${ds.length} 區，去重後 ${cityRoads.length} 題`);
    for (const d of ds) {
      const rs = roads.filter((r) => r.districts.includes(d.name));
      const segd = rs.filter((r) => r.segs.length).length;
      log(`  ${d.name.padEnd(4, '　')} ${pad(rs.length, 5)} 題（其中 ${pad(segd, 3)} 條有分段）`);
    }
  }
  const multi = roads.filter((r) => r.districts.length > 1).length;
  const dupNames = new Map<string, number>();
  for (const r of roads) dupNames.set(r.key, (dupNames.get(r.key) ?? 0) + 1);
  log('');
  log(`總題數（去重）：${roads.length}`);
  log(`  不同路名：${dupNames.size}；同名但在不同地方（自由輸入時要選是哪裡）額外 ${roads.length - dupNames.size} 題`);
  log(`  有分段的路：${roads.filter((r) => r.segs.length).length}（共 ${roads.reduce((n, r) => n + r.segs.length, 0)} 段）`);
  log(`  跨區的路：${multi}`);
  log(`  收錄的 OSM way：${kept.length}`);
  log('');
  log('排除：');
  let exWays = 0;
  for (const [reason, e] of [...excluded].sort((a, b) => b[1].ways - a[1].ways)) {
    exWays += e.ways;
    log(`  ${reason}：${e.ways} 條 way（${e.names.size} 個名稱）`);
  }
  log(`  ── 合計 ${exWays} 條 way`);
  log(`  沒有名字的 way（範圍內）：${unnamedComplete ? unnamedInArea : `${unnamedInArea}（部分區塊下載失敗，數字偏低）`}`);
  log(`  範圍外（超過一半不在 41 區內）：${outOfArea} 條 way`);
  if (multiValue) log(`  名稱含多個值（只取第一個）：${multiValue} 條 way`);
  if (renamedByOverride) log(`  overrides 改名：${renamedByOverride} 條 way`);
  log('');
  log(`用內政部全國路名資料（${moi.year} 年）校對：`);
  log(`  OSM 標成 service、但官方有這條路 → 收錄：${serviceRescued} 條 way`);
  log(`  沿區界的路，依官方資料補上隔壁區：${boundaryAdded} 次`);
  log(`  同名、經過同一區、但中間斷開（隧道、高架被排除等）→ 合成一條：${sameDistrictMerged} 段`);
  log(`  只有 service 路段、同區已有同名主路（停車場、側車道）→ 略過：${svcDropped} 段`);
  log(`  不到 ${FRAGMENT_M} 公尺的零碎小段（同區有更長的同名路，或官方這區沒有）→ 略過：${fragDropped} 段`);
  log('');
  log(`輸出檔案大小：map.topo.json ${(sizeTopo / 1e6).toFixed(2)} MB、roads-index.json ${(sizeIdx / 1e6).toFixed(2)} MB，合計 ${((sizeTopo + sizeIdx) / 1e6).toFixed(2)} MB`);
  log(`耗時 ${((Date.now() - t0) / 1000).toFixed(1)} 秒`);

  // 給人工檢查用：所有排除的名稱
  const exList = [...excluded].map(([reason, e]) => `## ${reason}\n${[...e.names].sort().join('、')}`).join('\n\n');
  await mkdir(CACHE, { recursive: true });
  await writeFile(path.join(CACHE, 'excluded-names.txt'), exList + '\n');
  await writeFile(path.join(CACHE, 'out-of-area.json'), JSON.stringify(outsideSample));

  // 官方路名對照：哪些官方的路題庫沒有、哪些題庫的路官方沒有（給人工檢查）
  const oursByDistrict = new Map<string, Set<string>>();
  for (const r of roads) for (const d of r.districts) {
    const set = oursByDistrict.get(d) ?? new Set<string>();
    set.add(r.key);
    oursByDistrict.set(d, set);
  }
  const cov: string[] = [`# 題庫 vs 內政部全國路名資料（${moi.year} 年）`, '', '只比對以「路」「街」「大道」結尾的基底路名（不分段）。', ''];
  let offTotal = 0, offHit = 0;
  const rowsCov: string[] = [];
  for (const d of districts) {
    const off = [...(official.get(d.name) ?? [])].filter((k) => /(路|街|大道)$/.test(k));
    const ours = oursByDistrict.get(d.name) ?? new Set<string>();
    const missing = off.filter((k) => !ours.has(k)).sort();
    const extra = [...ours].filter((k) => !(official.get(d.name)?.has(k))).sort();
    offTotal += off.length; offHit += off.length - missing.length;
    rowsCov.push(`## ${d.city}${d.name}：官方 ${off.length} 條，題庫有 ${off.length - missing.length} 條（${off.length ? Math.round(((off.length - missing.length) / off.length) * 100) : 100}%）`);
    if (missing.length) rowsCov.push(`- 官方有、題庫沒有（OSM 缺或只標成巷弄）：${missing.join('、')}`);
    if (extra.length) rowsCov.push(`- 題庫有、官方這區沒有（校園道路、OSM 錯字、跨區路段等，可用 overrides 處理）：${extra.join('、')}`);
    rowsCov.push('');
  }
  cov.push(`合計：官方 ${offTotal} 條，題庫涵蓋 ${offHit} 條（${((offHit / offTotal) * 100).toFixed(1)}%）`, '', ...rowsCov);
  await writeFile(path.join(ROOT, 'data', 'coverage.md'), cov.join('\n'));
  log(`  官方路名涵蓋率：${offHit}/${offTotal}（${((offHit / offTotal) * 100).toFixed(1)}%），明細見 data/coverage.md`);
  await writeFile(path.join(ROOT, 'data', 'stats.txt'), lines.join('\n') + '\n');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
