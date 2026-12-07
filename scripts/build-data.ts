/**
 * 台北路名大考驗：預先處理資料。
 *
 *   npm run build-data            # 用快取（.cache/）的原始資料重新處理
 *   npm run build-data -- --refresh  # 重新從 Overpass 下載道路資料
 *
 * 輸出：
 *   public/data/districts.topo.json  41 區區界（開站就載）
 *   public/data/roads/<區碼>.topo.json 該區的題目道路（id 對應索引；跨區的路每區各一份）
 *   public/data/base/<區碼>.topo.json 該區的底層路網（只是背景）
 *   public/data/crossings.json        交叉路口
 *   public/data/areas.json            生活圈（測試）：外框、題目 id、路口索引；道路和底層路網在 roads/、base/ 的 area-<id>.topo.json
 *   public/data/roads-index.json  題庫索引：id、正式名稱、所屬區、基底路名、段號
 *   data/stats.txt                 統計（每區題數、總題數、排除數）
 */
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { feature as topoFeature, quantize } from 'topojson-client';
import { presimplify, simplify as simplifyTopo } from 'topojson-simplify';
import osmtogeojson from 'osmtogeojson';
import { area as turfArea, difference as turfDifference, featureCollection, simplify as turfSimplify, bbox as turfBbox } from '@turf/turf';
import { topology } from 'topojson-server';
import { fetch as ufetch, EnvHttpProxyAgent, type Dispatcher } from 'undici';
import type { Feature, FeatureCollection, MultiPolygon, Polygon, MultiLineString } from 'geojson';
import { displayName, nameKey, splitSegment } from '../src/names';
import { makeClipper } from './clip';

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
/** 永遠不考：合併後短於這個長度（公尺） */
const NEVER_MIN_M = 150;
/** 簡單：各區重要度前幾 %（另外 trunk～secondary 也算） */
const EASY_TOP = 0.2;
/** 簡單：每區至少幾題（小區最多一半） */
const EASY_MIN_PER = 15;
/** 簡單模式的重要度下限（避免很冷門的區，前 20% 也是小路） */
const EASY_MIN_IMP = Number(process.env.EASY_MIN_IMP ?? 50);
/** 重要度到這個以上就至少是普通 */
const NORMAL_MIN_IMP = 45;
/** 每區補到 15 題時的重要度下限 */
const EASY_FILL_IMP = 42;
/** 同名路段相距多遠以內視為同一條路（公尺）。各段算同一條路；隧道、橋梁排除後留下的缺口也要接得起來 */
const CLUSTER_TOL_M = Number(process.env.CLUSTER_TOL_M ?? 1000);
/** 保留拓樸的簡化：三角形面積門檻（平方度，約 2 平方公尺）。路口是不同路共用的點，一定保留 */
const SIMPLIFY_MIN_W = 2e-10;
/** 同名路接不起來的端點，距離小於這個就補接（公尺） */
const GAP_TOL_M = 15;
/** 接好後短於這個長度、又沒接到其他路的碎線段，刪掉（公尺） */
const TINY_M = 30;
/** 雙線道路：同一條路、平行、相距這個距離內的車道（中央分隔島兩側、慢車道）合成一條（公尺） */
const DUAL_TOL_M = 40;
/** 小於這個面積的水域（池塘）不扣（平方公尺） */
const WATER_MIN_M2 = 30000;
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



/** 接成連續的線之後，還接不起來、但端點相距不到 tol 公尺的，直接補接 */
function joinGaps(lines: Coord[][], tol: number): Coord[][] {
  const out = lines.map((l) => l.slice());
  for (;;) {
    let best: [number, number, number, number] | null = null; // i, j, 接法, 距離
    for (let i = 0; i < out.length; i++) for (let j = i + 1; j < out.length; j++) {
      const a = out[i], b = out[j];
      const pairs: [Coord, Coord, number][] = [
        [a[a.length - 1], b[0], 0], [a[a.length - 1], b[b.length - 1], 1], [a[0], b[0], 2], [a[0], b[b.length - 1], 3],
      ];
      for (const [p, q, how] of pairs) {
        const d = segLen(p, q);
        if (d <= tol && (!best || d < best[3])) best = [i, j, how, d];
      }
    }
    if (!best) return out;
    const [i, j, how] = best;
    const a = out[i], b = out[j];
    const joined = how === 0 ? a.concat(b) : how === 1 ? a.concat(b.slice().reverse())
      : how === 2 ? a.slice().reverse().concat(b) : b.concat(a);
    out[i] = joined;
    out.splice(j, 1);
  }
}

/**
 * 有中央分隔島的路（OSM 上是兩條方向相反的單行道）：每個點移到它和對面那條線的中點，
 * 兩條線就疊在中心線上，畫出來、亮起來都是「一條」路。
 */
function collapseDual(ways: { coords: Coord[]; ow: number; rb: boolean }[], tol: number): number {
  // 同一條路的平行分隔車道（單行對向、或旁邊的慢車道／側車道）：每個點移到
  // 「自己 + 每條平行、tol 內的其他車道上的垂足」的平均；做幾輪，三條也會收成一條。
  // 路口附近找不到並排車道的點（垂足落在線段外），沿用同一條線上最近的已移動點的位移，
  // 免得路口留下一個個小菱形。
  const ones = ways.filter((w) => !w.rb && w.coords.length >= 2);
  if (ones.length < 2) return 0;
  const movedSet = new Set<string>();
  for (let pass = 0; pass < 3; pass++) {
    const segs = ones.map((w) => toXY(w.coords));
    const out = ones.map((w, wi) => {
      const xy = segs[wi];
      const n = w.coords.length;
      const disp: (null | [number, number])[] = new Array(n).fill(null);
      for (let i = 0; i < n; i++) {
        const i0 = Math.max(0, i - 1), i1 = Math.min(n - 1, i + 1);
        let dx = xy[i1 * 2] - xy[i0 * 2], dy = xy[i1 * 2 + 1] - xy[i0 * 2 + 1];
        const dl = Math.hypot(dx, dy) || 1; dx /= dl; dy /= dl;
        const px = xy[i * 2], py = xy[i * 2 + 1];
        let sx0 = px, sy0 = py, cnt = 1;
        for (let oj = 0; oj < segs.length; oj++) {
          if (oj === wi) continue;
          const q = segs[oj];
          let best = tol, bx = 0, by = 0;
          for (let k = 2; k < q.length; k += 2) {
            const ax = q[k - 2], ay = q[k - 1], ex = q[k], ey = q[k + 1];
            const sx = ex - ax, sy = ey - ay;
            const l2 = sx * sx + sy * sy;
            if (!l2) continue;
            const sl = Math.sqrt(l2);
            if (Math.abs((sx / sl) * dx + (sy / sl) * dy) < 0.9) continue; // 要平行（不管方向）
            const t = ((px - ax) * sx + (py - ay) * sy) / l2;
            if (t < -0.02 || t > 1.02) continue; // 垂足要在線段上：前後相接的同名線段不算
            const fx = ax + t * sx, fy = ay + t * sy;
            const d = Math.hypot(px - fx, py - fy);
            if (d < best) { best = d; bx = fx; by = fy; }
          }
          if (best < tol && best > 0.3) { sx0 += bx; sy0 += by; cnt++; }
        }
        if (cnt > 1) disp[i] = [sx0 / cnt - px, sy0 / cnt - py];
      }
      // 沒找到並排車道的點：用同一條線上 25 公尺內最近的已移動點的位移
      const res: Coord[] = w.coords.map((c, i) => {
        let d = disp[i];
        if (!d) {
          let bestL = 25;
          for (const dir of [-1, 1]) {
            let L = 0;
            for (let j = i + dir; j >= 0 && j < n; j += dir) {
              L += Math.hypot(xy[j * 2] - xy[(j - dir) * 2], xy[j * 2 + 1] - xy[(j - dir) * 2 + 1]);
              if (L >= bestL) break;
              if (disp[j]) { bestL = L; d = disp[j]; break; }
            }
          }
        }
        if (!d) return c;
        if (Math.hypot(d[0], d[1]) > 0.3) movedSet.add(wi + ':' + i);
        return [(xy[i * 2] + d[0]) / KX, (xy[i * 2 + 1] + d[1]) / KY] as Coord;
      });
      return res;
    });
    ones.forEach((w, i) => { w.coords = out[i]; });
  }
  return movedSet.size;
}

/**
 * 雙線合成中線後，兩條車道幾乎疊在一起：長的先留，後面的線段如果已經被留下的線蓋住
 * （tol 公尺內）就剪掉，只留沒蓋到的部分。不剪的話接線時會變成「去了又回來」的線，
 * 簡化時會被壓扁不見。
 */
function dropCovered(lines: Coord[][], tol: number): Coord[][] {
  const len = (l: Coord[]) => { const xy = toXY(l); let s = 0; for (let i = 2; i < xy.length; i += 2) s += Math.hypot(xy[i] - xy[i - 2], xy[i + 1] - xy[i - 1]); return s; };
  const order = lines.map((l, i) => [i, len(l)] as const).sort((a, b) => b[1] - a[1]);
  const kept: Float64Array[] = [];
  const out: Coord[][] = [];
  const near = (x: number, y: number) => {
    for (const q of kept) for (let k = 2; k < q.length; k += 2) {
      const ax = q[k - 2], ay = q[k - 1], sx = q[k] - ax, sy = q[k + 1] - ay;
      const l2 = sx * sx + sy * sy;
      const t = l2 ? Math.max(0, Math.min(1, ((x - ax) * sx + (y - ay) * sy) / l2)) : 0;
      if (Math.hypot(x - ax - t * sx, y - ay - t * sy) <= tol) return true;
    }
    return false;
  };
  for (const [i] of order) {
    const l = lines[i];
    const xy = toXY(l);
    const n = l.length;
    const cov = Array.from({ length: n }, (_, j) => near(xy[j * 2], xy[j * 2 + 1]));
    // 線段被蓋住：兩端和中點都在已留下的線旁邊
    const segCov = Array.from({ length: n - 1 }, (_, j) => cov[j] && cov[j + 1]
      && near((xy[j * 2] + xy[j * 2 + 2]) / 2, (xy[j * 2 + 1] + xy[j * 2 + 3]) / 2));
    let run: Coord[] = [];
    const flush = () => { if (run.length >= 2) { out.push(run); kept.push(toXY(run)); } run = []; };
    for (let j = 0; j < n - 1; j++) {
      if (segCov[j]) { flush(); continue; }
      if (!run.length) run.push(l[j]);
      run.push(l[j + 1]);
    }
    flush();
  }
  return out;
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
  /** 有名但短、OSM 等級低的路：強制收錄，重要度直接 90。「路名」或「區名:路名」（同名路很多時指定是哪一區的） */
  famous?: string[];
}

/** 市區快速道路、高架道路（洲美快速道路、建國高架道路、市民大道高架道路…） */
function isXway(name: string): boolean {
  return /(快速道路|高架道路)$/.test(splitSegment(name).base);
}

function excludeReason(name: string, hw: string): string | null {
  if (/[巷弄衖衕]/.test(name)) return '名稱含巷／弄';
  if (hw === 'motorway' || /高速公路|國道(?!路)/.test(name)) return '國道';
  if (/_link$/.test(hw) || /匝道|交流道/.test(name)) return '匝道';
  // v1.4：市區快速道路、高架道路收錄（難度普通）；省道的快速公路（東西向、西濱）仍不收
  if (/快速公路/.test(name)) return '快速公路（省道）';
  if (/快速道路|高架/.test(name) && !isXway(name)) return '快速道路／高架（名稱不是「…快速道路」「…高架道路」）';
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
  /** 單行道：1 順向、-1 逆向、0 雙向 */
  ow: number;
  /** 圓環 */
  rb: boolean;
  len: number;
  credit: Map<number, number>;
}

/** Sutherland–Hodgman：把多邊形 subject 裁到凸多邊形 clip 裡面（生活圈的外框用） */
function clipConvex(subject: Coord[], clip: Coord[], label: string): Coord[] {
  const n = clip.length;
  const area2 = clip.reduce((s, p, i) => s + p[0] * clip[(i + 1) % n][1] - clip[(i + 1) % n][0] * p[1], 0);
  const sign = Math.sign(area2);
  for (let i = 0; i < n; i++) {
    const [a, b, c] = [clip[i], clip[(i + 1) % n], clip[(i + 2) % n]];
    if (Math.sign((b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0])) === -sign)
      throw new Error(`生活圈 ${label}：有限縮區時多邊形要是凸的`);
  }
  const inside = (p: Coord, a: Coord, b: Coord) => sign * ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])) >= 0;
  const cross = (p: Coord, q: Coord, a: Coord, b: Coord): Coord => {
    const r = [q[0] - p[0], q[1] - p[1]], s2 = [b[0] - a[0], b[1] - a[1]];
    const t = ((a[0] - p[0]) * s2[1] - (a[1] - p[1]) * s2[0]) / (r[0] * s2[1] - r[1] * s2[0]);
    return [p[0] + t * r[0], p[1] + t * r[1]];
  };
  let out = subject;
  for (let i = 0; i < n && out.length; i++) {
    const a = clip[i], b = clip[(i + 1) % n], inp = out;
    out = [];
    for (let j = 0; j < inp.length; j++) {
      const p = inp[j], q = inp[(j + 1) % inp.length];
      const pi = inside(p, a, b), qi = inside(q, a, b);
      if (pi) out.push(p);
      if (pi !== qi) out.push(cross(p, q, a, b));
    }
  }
  return out;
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

  // 2b. 底層路網（所有道路，含巷弄、沒名字的）和水域 -------------------------------
  // 底層路網只用來畫極淡的線，讓路網看起來連續；不算題目
  console.log('2b. 底層路網與水域');
  const baseWays: { id: number; coords: Coord[] }[] = [];
  for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) {
    const s = S + ((N - S) * r) / ROWS, n = S + ((N - S) * (r + 1)) / ROWS;
    const w = W + ((E - W) * c) / COLS, e = W + ((E - W) * (c + 1)) / COLS;
    const bb = `${s.toFixed(5)},${w.toFixed(5)},${n.toFixed(5)},${e.toFixed(5)}`;
    const tag = `tile-${r}-${c}`;
    const all = await cached(`overpass/${tag}-all.json`, () => overpass(
      `[out:json][timeout:900][bbox:${bb}];way["highway"~"^(${FETCH_TYPES.join('|')})$"];out skel geom;`,
      `${tag} 全部道路`), REFRESH);
    for (const el of all.elements) {
      if (el.type === 'way' && el.geometry?.length >= 2) baseWays.push({ id: el.id, coords: el.geometry.map((g: any) => [g.lon, g.lat] as Coord) });
    }
  }
  const waterRaw = await cached('overpass/water.json', () => overpass(
    `[out:json][timeout:900][bbox:${S.toFixed(5)},${W.toFixed(5)},${N.toFixed(5)},${E.toFixed(5)}];` +
    `(way["natural"="water"];relation["natural"="water"];way["waterway"="riverbank"];relation["waterway"="riverbank"];way["water"="river"];relation["water"="river"];);out geom;`,
    '水域'), REFRESH);
  console.log(`   底層路網 ${baseWays.length} 條 way；水域 ${waterRaw.elements.length} 筆`);
  const box = `${S.toFixed(5)},${W.toFixed(5)},${N.toFixed(5)},${E.toFixed(5)}`;
  const busRaw = await cached('overpass/bus.json', () => overpass(
    `[out:json][timeout:900][bbox:${box}];relation["route"="bus"];way(r);out ids;`, '公車路線經過的 way'), REFRESH);
  const busWays = new Set<number>(busRaw.elements.filter((e: any) => e.type === 'way').map((e: any) => e.id));
  const mrtRaw = await cached('overpass/mrt.json', () => overpass(
    `[out:json][timeout:300][bbox:${box}];(node["railway"="station"]["station"~"^(subway|light_rail|monorail)$"];` +
    `node["railway"="station"]["subway"="yes"];node["public_transport"="station"]["subway"="yes"];);out body;`, '捷運站'), REFRESH);
  const mrtLinesRaw = await cached('overpass/mrt-lines.json', () => overpass(
    `[out:json][timeout:180][bbox:${box}];relation["route"~"^(subway|light_rail|monorail)$"];out body;way(r);out geom qt;`, '捷運路線'), REFRESH);
  // 同一站常有好幾個點（不同路線），用站名合併取平均位置
  const stAcc = new Map<string, { x: number; y: number; n: number }>();
  for (const e of mrtRaw.elements) {
    const nm = String(e.tags?.name ?? '').split(/[;／/]/)[0].replace(/[(（].*$/, '').trim().replace(/站$/, '').replace(/^臺/, '台');
    if (!nm || typeof e.lat !== 'number') continue;
    const a = stAcc.get(nm) ?? { x: 0, y: 0, n: 0 };
    a.x += e.lon; a.y += e.lat; a.n++;
    stAcc.set(nm, a);
  }
  const stations = [...stAcc].map(([name, a]) => ({ name: name + '站', lon: a.x / a.n, lat: a.y / a.n }))
    .filter((st) => districts.some((d) => pointInDistrict(d, st.lon, st.lat)))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant'));
  console.log(`   公車路線經過的 way ${busWays.size} 條；捷運站 ${stations.length} 站`);
  // 每個座標點屬於哪些 way，用來判斷一段路有沒有接到別的路
  const vkey = (c: Coord) => c[0].toFixed(7) + ',' + c[1].toFixed(7);
  const vtxWays = new Map<string, number[]>();
  for (const w of baseWays) for (const c of w.coords) {
    const k = vkey(c);
    const arr = vtxWays.get(k);
    if (!arr) vtxWays.set(k, [w.id]);
    else if (!arr.includes(w.id)) arr.push(w.id);
  }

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
  let svcDropped = 0, fragDropped = 0, tinyDropped = 0, dualMoved = 0;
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
      if (/道路$/.test(bk) && !officialAll.has(bk) && !isXway(name)) reason = '道路泛稱（產業道路、聯外道路、無名道路等，官方路名資料沒有）';
    }
    if (reason) { addExcluded(reason, name); continue; }
    kept.push({
      id: el.id, name, key, hw, en: el.tags['name:en'], coords, len, credit,
      ow: el.tags.oneway === '-1' ? -1 : /^(yes|1|true)$/.test(el.tags.oneway ?? '') ? 1 : 0,
      rb: /roundabout|circular/.test(el.tags.junction ?? ''),
    });
  }
  let unnamedInArea = 0;
  for (const [, c] of unnamedIds) {
    if (districts.some((d) => pointInDistrict(d, c[0], c[1]))) unnamedInArea++;
  }

  // 4. 同名分組 → 依空間連通拆成獨立的路 --------------------------------------
  // 一條路的各段（中山北路一段～七段）合成一題；不同地方的同名路是不同的題目
  console.log('4. 同名路段合併（各段合成一條路；相距 ' + CLUSTER_TOL_M + 'm 內視為同一條路）');
  // 分組的鍵是「縣市＋路名」：台北市和新北市的同名路（例如兩岸的環河北路）絕對不合併
  const cityOf = (w: WayRec) => {
    let best = -1, bl = -1;
    for (const [d, l] of w.credit) if (d >= 0 && l > bl) { best = d; bl = l; }
    return districts[best].city;
  };
  const groups = new Map<string, WayRec[]>();
  for (const w of kept) {
    const gk = cityOf(w) + '|' + nameKey(splitSegment(w.name).base);
    const g = groups.get(gk) ?? [];
    g.push(w);
    groups.set(gk, g);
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
    ways: WayRec[];
    imp: number; tier: number; famous: boolean;
  }
  const roads: Road[] = [];
  const mode = <T>(arr: (T | undefined)[]): T | undefined => {
    const m = new Map<T, number>();
    for (const v of arr) if (v !== undefined) m.set(v, (m.get(v) ?? 0) + 1);
    let best: T | undefined, bc = 0;
    for (const [v, c] of m) if (c > bc) { best = v; bc = c; }
    return best;
  };
  for (const [gk, ways] of groups) {
    const [city, key] = gk.split('|');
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
        if (d < 0 || districts[d].city !== city) continue;
        credit.set(d, (credit.get(d) ?? 0) + l);
        total += l;
      }
      let best = -1, bestL = -1;
      for (const [d, l] of credit) if (l > bestL) { best = d; bestL = l; }
      const ds = [...credit].filter(([d, l]) => d === best || l >= DISTRICT_MIN_M || l >= DISTRICT_MIN_RATIO * total)
        .map(([d]) => districts[d].name);
      // 沿著區界的路：官方資料說隔壁區也有這條路、而且路離該區很近，就也算進去
      for (const d of districts) {
        if (d.city !== city || ds.includes(d.name) || !officialHas(d.name, key)) continue;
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
      // 快速道路、高架道路在同一個縣市只有一條（中間被隧道、橋切開也是同一條）
      if (protos[i].ds.some((d) => protos[j].ds.includes(d)) || isXway(protos[i].cws[0].name)) pu.union(i, j);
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
      // 碎線段：端點相連的 way 算一組，整組不到 30 公尺、又沒接到任何其他路的，刪掉
      const cu = new UnionFind(cws.length);
      const endAt = new Map<string, number>();
      cws.forEach((w, i) => {
        for (const c of [w.coords[0], w.coords[w.coords.length - 1]]) {
          const k = vkey(c), j = endAt.get(k);
          if (j === undefined) endAt.set(k, i); else cu.union(i, j);
        }
      });
      const comps = new Map<number, WayRec[]>();
      cws.forEach((w, i) => { const r = cu.find(i); comps.set(r, [...(comps.get(r) ?? []), w]); });
      const live: WayRec[] = [];
      for (const comp of comps.values()) {
        const ids = new Set(comp.map((w) => w.id));
        const clen = comp.reduce((n, w) => n + lineLen(w.coords), 0);
        const touches = comp.some((w) => w.coords.some((c) => (vtxWays.get(vkey(c)) ?? []).some((id) => !ids.has(id))));
        if (clen < TINY_M && !touches) { tinyDropped += comp.length; continue; }
        live.push(...comp);
      }
      if (!live.length) continue;
      const geom = live.map((w) => ({ coords: w.coords.slice(), ow: w.ow, rb: w.rb }));
      dualMoved += collapseDual(geom, DUAL_TOL_M);
      const lines = joinGaps(mergeLines(dropCovered(geom.map((g) => g.coords), 3)), GAP_TOL_M);
      let cx = 0, cy = 0, n = 0;
      for (const l of lines) for (const c of l) { cx += c[0]; cy += c[1]; n++; }
      roads.push({
        name, key, segs, en: mode(cws.map((w) => w.en)), districts: ds, lines, len: total,
        cls: Math.max(...cws.map((w) => CLASS_RANK[w.hw] ?? 0)), cx: cx / n, cy: cy / n,
        svc: cws.every((w) => w.hw === 'service'), ways: live, imp: 0, tier: 3, famous: false,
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

  // 4b. 永遠不考的路、知名老街、重要度、難度 -------------------------------
  console.log('4b. 重要度分級');
  // 知名街道：「路名」或「區名:路名」
  const famousSpec = (overrides.famous ?? []).map((s) => {
    const m = s.split(/[:：]/);
    return m.length > 1 ? { d: m[0].trim(), k: nameKey(m[1]) } : { d: null as string | null, k: nameKey(m[0]) };
  });
  const famousHit = new Set<number>();
  roads.forEach((r) => {
    famousSpec.forEach((f, i) => {
      if (r.key === f.k && (!f.d || r.districts.includes(f.d))) { r.famous = true; famousHit.add(i); }
    });
  });
  const famousMissing = (overrides.famous ?? []).filter((_, i) => !famousHit.has(i));
  // 主要道路（primary～tertiary）的點，用 500 公尺格子查「附近有沒有主要道路」
  const MAJOR = new Set(['trunk', 'primary', 'secondary', 'tertiary']);
  const majorGrid = new Set<string>();
  const cell = (x: number, y: number) => Math.floor(x / 500) + ',' + Math.floor(y / 500);
  for (const el of rawWays.values()) {
    if (!MAJOR.has(el.tags?.highway)) continue;
    const xy = toXY((el.geometry ?? []).filter(Boolean).map((g: any) => [g.lon, g.lat] as Coord));
    for (let i = 0; i < xy.length; i += 2) majorGrid.add(cell(xy[i], xy[i + 1]));
  }
  const nearMajor = (cs: Coord[]) => {
    const xy = toXY(cs);
    for (let i = 0; i < xy.length; i += 2) {
      const cx = Math.floor(xy[i] / 500), cy = Math.floor(xy[i + 1] / 500);
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) if (majorGrid.has((cx + dx) + ',' + (cy + dy))) return true;
    }
    return false;
  };
  const NEVER_HW = new Set(['service', 'track', 'living_street', 'path', 'footway', 'pedestrian']);
  const neverCount = new Map<string, number>();
  const never = (why: string) => { neverCount.set(why, (neverCount.get(why) ?? 0) + 1); return true; };
  for (let i = roads.length - 1; i >= 0; i--) {
    const r = roads[i];
    if (r.famous) continue;
    const hws = new Set(r.ways.map((w) => w.hw));
    const drop =
      (r.len < NEVER_MIN_M && never(`合併後不到 ${NEVER_MIN_M} 公尺`)) ||
      ([...hws].every((h) => NEVER_HW.has(h)) && never('全部是 service／living_street／pedestrian 等非一般道路')) ||
      (/社區|新村|產業道路|便道/.test(r.name) && never('名稱含社區、新村、產業道路、便道')) ||
      ([...hws].every((h) => h === 'unclassified' || h === 'road') && !nearMajor(r.lines.flat()) && never('山上的產業道路（unclassified，500 公尺內沒有主要道路）'));
    if (drop) roads.splice(i, 1);
  }
  // 道路等級分數
  const HW_SCORE: Record<string, number> = {
    trunk: 100, primary: 90, secondary: 72, tertiary: 52, unclassified: 28, residential: 22, road: 18,
    living_street: 10, pedestrian: 10, service: 8,
  };
  // 相交：同一個 OSM 節點上有兩條不同題目道路
  const vtxRoads = new Map<string, Set<number>>();
  roads.forEach((r, ri) => {
    for (const w of r.ways) for (const c of w.coords) {
      const k = vkey(c);
      const s = vtxRoads.get(k);
      if (s) s.add(ri); else vtxRoads.set(k, new Set([ri]));
    }
  });
  const crossCount = roads.map(() => new Set<number>());
  for (const set of vtxRoads.values()) if (set.size > 1) for (const a of set) for (const b of set) if (a !== b) crossCount[a].add(b);
  // 捷運站 300 公尺
  const stXY = stations.map((st) => { const a = toXY([[st.lon, st.lat]]); return [a[0], a[1]] as const; });
  const nearStation = (r: Road) => {
    let best = Infinity, bi = -1;
    for (const l of r.lines) {
      const xy = toXY(l);
      for (let i = 0; i < xy.length; i += 2) stXY.forEach(([sx, sy], si) => {
        const d = Math.hypot(xy[i] - sx, xy[i + 1] - sy);
        if (d < best) { best = d; bi = si; }
      });
    }
    return { dist: best, idx: bi };
  };
  const stationOf = new Map<Road, { dist: number; idx: number }>();
  for (const r of roads) {
    const hwTop = Math.max(...r.ways.map((w) => HW_SCORE[w.hw] ?? 10));
    const lenScore = Math.max(0, Math.min(1, Math.log10(Math.max(r.len, 1) / 150) / Math.log10(8000 / 150)));
    const crossScore = Math.min(1, crossCount[roads.indexOf(r)].size / 20);
    const busLen = r.ways.filter((w) => busWays.has(w.id)).reduce((n, w) => n + w.len, 0);
    const busScore = Math.min(1, busLen / Math.max(1, r.len) / 0.5);
    const st = nearStation(r);
    stationOf.set(r, st);
    const mrtScore = st.dist <= 300 ? 1 : 0;
    r.imp = Math.round(0.45 * hwTop + 100 * (0.2 * lenScore + 0.15 * crossScore + 0.12 * busScore + 0.08 * mrtScore));
    if (r.famous) r.imp = Math.max(r.imp, 90);
    // 市區快速道路、高架道路：固定放在普通
    if (isXway(r.name)) r.imp = Math.max(NORMAL_MIN_IMP, Math.min(EASY_MIN_IMP - 1, r.imp));
  }
  // 難度：1 簡單、2 普通、3 困難
  //   簡單：trunk／primary／secondary、各區重要度前 20%、知名街道
  //   普通：簡單＋tertiary＋超過 400 公尺的 residential／unclassified
  const topCut = new Map<string, number>();
  const fillCut = new Map<string, number>();
  for (const d of districts) {
    const imps = roads.filter((r) => r.districts.includes(d.name)).map((r) => r.imp).sort((a, b) => b - a);
    // 前 20%，但每區至少 15 題（小區最多一半）
    const at = (n: number) => (imps.length ? imps[Math.max(0, Math.min(imps.length, n) - 1)] : 101);
    topCut.set(d.name, Math.max(EASY_MIN_IMP, at(Math.ceil(imps.length * EASY_TOP))));
    fillCut.set(d.name, Math.max(EASY_FILL_IMP, at(Math.min(EASY_MIN_PER, Math.floor(imps.length / 2)))));
  }
  for (const r of roads) {
    const hws = new Set(r.ways.map((w) => w.hw));
    const major = ['trunk', 'primary', 'secondary'].some((h) => hws.has(h));
    const top = r.districts.some((d) => r.imp >= (topCut.get(d) ?? 101) || r.imp >= (fillCut.get(d) ?? 101));
    if (isXway(r.name)) r.tier = 2;
    else if (r.famous || (major && r.imp >= EASY_MIN_IMP) || top) r.tier = 1;
    else if (hws.has('tertiary') || (r.len >= 400 && (hws.has('residential') || hws.has('unclassified'))) || r.imp >= NORMAL_MIN_IMP) r.tier = 2;
    else r.tier = 3;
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
  // 水域：河面、湖面從區的範圍扣掉，畫出來直接露出背景色；區界沿著新的邊緣畫
  const waterGJ = osmtogeojson(waterRaw as any) as FeatureCollection;
  const waters = waterGJ.features
    .filter((f) => f.geometry && (f.geometry.type === 'Polygon' || f.geometry.type === 'MultiPolygon'))
    .filter((f) => turfArea(f as any) >= WATER_MIN_M2)
    .map((f) => turfSimplify(f as any, { tolerance: 0.00002, highQuality: false }) as Feature<Polygon | MultiPolygon>);
  const wBoxes = waters.map((f) => turfBbox(f as any));
  let waterCut = 0;
  const landGeom = (d: District): Polygon | MultiPolygon => {
    const hits = waters.filter((_, i) => {
      const b = wBoxes[i];
      return !(b[0] > d.bbox[2] || b[2] < d.bbox[0] || b[1] > d.bbox[3] || b[3] < d.bbox[1]);
    });
    if (!hits.length) return d.feature.geometry;
    try {
      const diff = turfDifference(featureCollection([d.feature as any, ...hits]));
      if (!diff) return d.feature.geometry;
      waterCut++;
      return diff.geometry as Polygon | MultiPolygon;
    } catch (err) {
      console.log(`   ${d.name} 扣水域失敗：${(err as Error).message}`);
      return d.feature.geometry;
    }
  };
  const districtFC: FeatureCollection = {
    type: 'FeatureCollection',
    features: districts.map((d) => ({ type: 'Feature', id: d.idx, properties: { n: d.name }, geometry: landGeom(d) })),
  };
  console.log(`   水域 ${waters.length} 塊（≥ ${WATER_MIN_M2 / 10000} 公頃），扣掉水域的區：${waterCut}`);
  // 保留拓樸的簡化：所有道路一起轉 TopoJSON，共用的點（路口）是弧線端點，不會被簡化掉
  const simplifyAll = (objs: Record<string, FeatureCollection>, minW = SIMPLIFY_MIN_W, q = 1e5) =>
    quantize(simplifyTopo(presimplify(topology(objs as any) as any), minW) as any, q);
  const topo = simplifyAll({ roads: roadFC, districts: districtFC });
  let straightWarnings = 0;

  // 按區切檔：區界一個檔（首頁縮圖要用，開站就載）；道路、底層路網每區一個檔，只載選中的區
  // 只清掉裡面的檔案、不刪資料夾（開發伺服器開著時，資料夾整個重建會讀不到新檔）
  for (const dir of ['roads', 'base']) {
    if (!existsSync(path.join(OUT, dir))) continue;
    for (const f of await readdir(path.join(OUT, dir))) await rm(path.join(OUT, dir, f), { force: true });
  }
  for (const old of ['map.topo.json', 'base.topo.json']) await rm(path.join(OUT, old), { force: true });
  await mkdir(path.join(OUT, 'roads'), { recursive: true });
  await mkdir(path.join(OUT, 'base'), { recursive: true });
  await writeFile(path.join(OUT, 'districts.topo.json'), JSON.stringify(
    quantize(topology({ districts: topoFeature(topo, topo.objects.districts) } as any) as any, 1e5)));
  // 道路先整體簡化（共用路口不會跑掉），再分到各區；跨區的路每個區都放一份，幾何完全一樣
  const simplifiedRoads = (topoFeature(topo, topo.objects.roads) as unknown as FeatureCollection<MultiLineString>).features;
  // 檢查：簡化後超過 300 公尺的直線，沿線要貼著 OSM 原本的路；沒貼著就是硬接出來的線（例如跨河）
  {
    let warned = 0;
    for (const f of simplifiedRoads) {
      const r = roads[Number(f.id) - 1];
      const orig = r.ways.map((w) => toXY(w.coords));
      const near = (x: number, y: number) => orig.some((q) => {
        for (let k = 2; k < q.length; k += 2) {
          const ax = q[k - 2], ay = q[k - 1], sx = q[k] - ax, sy = q[k + 1] - ay;
          const l2 = sx * sx + sy * sy;
          const t = l2 ? Math.max(0, Math.min(1, ((x - ax) * sx + (y - ay) * sy) / l2)) : 0;
          if (Math.hypot(x - ax - t * sx, y - ay - t * sy) <= 40) return true;
        }
        return false;
      });
      for (const line of f.geometry.coordinates) for (let i = 1; i < line.length; i++) {
        const a = line[i - 1] as Coord, b = line[i] as Coord;
        if (segLen(a, b) <= 300) continue;
        const xy = toXY([a, b]);
        const bad = [0.25, 0.5, 0.75].some((t) => !near(xy[0] + (xy[2] - xy[0]) * t, xy[1] + (xy[3] - xy[1]) * t));
        if (bad) { warned++; console.log(`   警告：${r.name}（${r.districts.join('、')}）有一段 ${Math.round(segLen(a, b))} 公尺的直線沒有對應 OSM 原始道路`); }
      }
    }
    console.log(`   跨河／硬接直線檢查：${warned ? warned + ' 處警告' : '沒有問題'}`);
    straightWarnings = warned;
  }
  // v1.4：道路一律裁切到區界裡面（用沒扣水域的原始區界，河邊的路不會被切掉）。
  // 相鄰兩區一起選時，兩邊在同一條邊界上切，路是連續的。
  const clippers = districts.map((d) => makeClipper(d.rings));
  let roadBytes = 0, boundaryOnly = 0, droppedListing = 0;
  for (const d of districts) {
    const cl = clippers[d.idx];
    const feats: Feature<MultiLineString>[] = [];
    for (const f of simplifiedRoads) {
      const r = roads[Number(f.id) - 1];
      const lines = f.geometry.coordinates as Coord[][];
      let pieces = cl.clip(lines);
      const listed = r.districts.includes(d.name);
      // 沿著區界的路（官方說兩區都有，路剛好畫在隔壁那側）：改用區界 40 公尺內的部分
      if (listed && pieces.reduce((n, l) => n + lineLen(l), 0) < 50) {
        const near = cl.clipNear(lines, BOUNDARY_TOL_M);
        if (near.length) { pieces = near; boundaryOnly++; }
      }
      if (!pieces.length) {
        // 這區完全看不到這條路：不算這區的題目
        if (listed) { r.districts = r.districts.filter((n) => n !== d.name); droppedListing++; }
        continue;
      }
      feats.push({ type: 'Feature', id: f.id, properties: f.properties, geometry: { type: 'MultiLineString', coordinates: pieces } });
    }
    const json = JSON.stringify(quantize(topology({ roads: { type: 'FeatureCollection', features: feats } } as any) as any, 1e5));
    roadBytes += json.length;
    await writeFile(path.join(OUT, 'roads', `${d.code}.topo.json`), json);
  }
  console.log(`   裁切：沿區界只取 ${BOUNDARY_TOL_M} 公尺內的 ${boundaryOnly} 次；區內完全看不到、從所屬區拿掉 ${droppedListing} 次`);

  // 底層路網：所有道路（含巷弄、沒名字的），只畫極淡的線，不算題目；地圖載好後才載。一樣裁切到區界
  const baseBy = new Map<number, Coord[][]>();
  for (const w of baseWays) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of w.coords) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
    for (const d of districts) {
      if (x0 > d.bbox[2] || x1 < d.bbox[0] || y0 > d.bbox[3] || y1 < d.bbox[1]) continue;
      const pieces = clippers[d.idx].clip([w.coords]);
      if (!pieces.length) continue;
      let arr = baseBy.get(d.idx);
      if (!arr) baseBy.set(d.idx, (arr = []));
      arr.push(...pieces);
    }
  }
  let baseBytes = 0;
  for (const d of districts) {
    const lines = mergeLines(baseBy.get(d.idx) ?? []);
    const t = simplifyAll({
      net: { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: { type: 'MultiLineString', coordinates: lines } }] },
    } as any, 3e-9, 4e4); // 只是背景，簡化多一點、精度約 2 公尺就夠
    const json = JSON.stringify(t);
    baseBytes += json.length;
    await writeFile(path.join(OUT, 'base', `${d.code}.topo.json`), json);
  }
  console.log(`   道路 ${districts.length} 檔 ${(roadBytes / 1e6).toFixed(1)} MB，底層路網 ${(baseBytes / 1e6).toFixed(1)} MB`);

  // 捷運路網圖（開關打開才載）：每條線一個顏色；同一條線的兩個方向、支線合在一起
  {
    const wayGeom = new Map<number, Coord[]>();
    for (const e of mrtLinesRaw.elements) if (e.type === 'way' && e.geometry) wayGeom.set(e.id, e.geometry.map((g: any) => [g.lon, g.lat] as Coord));
    // 依路線代號分組（兩個方向、支線、直達車普通車都算同一條線），顏色用各線代表色
    const LINE: Record<string, [string, string]> = {
      BL: ['板南線', '#0070bd'], BR: ['文湖線', '#c48c31'], R: ['淡水信義線', '#e3002c'], G: ['松山新店線', '#008659'],
      O: ['中和新蘆線', '#f8b61c'], Y: ['環狀線', '#ffdb00'], A: ['機場捷運', '#8246af'], K: ['安坑輕軌', '#c3b091'],
      V: ['淡海輕軌', '#e96b7b'], LB: ['三鶯線', '#6db7d0'], XB: ['新北投支線', '#fd92a3'],
    };
    const byLine = new Map<string, { name: string; colour: string; ways: Set<number> }>();
    for (const e of mrtLinesRaw.elements) {
      if (e.type !== 'relation') continue;
      const ref = /新北投/.test(`${e.tags?.name ?? ''}${e.tags?.ref ?? ''}`) ? 'XB' : String(e.tags?.ref ?? '');
      const def = LINE[ref] ?? [String(e.tags?.name ?? ref), String(e.tags?.colour ?? '#888888')];
      const cur = byLine.get(ref) ?? { name: def[0], colour: def[1], ways: new Set<number>() };
      for (const m of e.members ?? []) if (m.type === 'way' && !/platform|stop/.test(m.role ?? '')) cur.ways.add(m.ref);
      byLine.set(ref, cur);
    }
    const r5 = (v: number) => Math.round(v * 1e5) / 1e5;
    const mrtOut = [...byLine.values()].map((l) => ({
      n: l.name, c: l.colour,
      g: mergeLines([...l.ways].map((id) => wayGeom.get(id)).filter((g): g is Coord[] => !!g && g.length > 1))
        .map((line) => line.map(([x, y]) => [r5(x), r5(y)])),
    })).filter((l) => l.g.length);
    await writeFile(path.join(OUT, 'mrt.json'), JSON.stringify(mrtOut));
    console.log(`   捷運路網圖：${mrtOut.length} 條線（${mrtOut.map((l) => l.n).join('、')}）`);
  }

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
      imp: r.imp, t: r.tier, ...(isXway(r.name) ? { x: 1 } : {}),
      ...(stationOf.get(r)!.idx >= 0 && stationOf.get(r)!.dist <= 1500 ? { st: stationOf.get(r)!.idx } : {}),
    })),
    stations: stations.map((st) => [st.name, Math.round(st.lon * 1e5) / 1e5, Math.round(st.lat * 1e5) / 1e5]),
    aliases,
  };
  // 交叉路口：兩條題目道路共用的 OSM 節點；同一對路 300 公尺內的點合成一個（取平均）
  const idOf = new Map<Road, number>(roads.map((r, i) => [r, i + 1]));
  const pairPts = new Map<string, Coord[]>();
  const vtx2 = new Map<string, Set<number>>();
  for (const r of roads) for (const w of r.ways) for (const c of w.coords) {
    const k = vkey(c);
    const set = vtx2.get(k) ?? new Set<number>();
    set.add(idOf.get(r)!);
    vtx2.set(k, set);
  }
  for (const [k, set] of vtx2) {
    if (set.size < 2) continue;
    const [x, y] = k.split(',').map(Number);
    const ids = [...set].sort((a, b) => a - b);
    for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
      const pk = ids[i] + ',' + ids[j];
      const arr = pairPts.get(pk) ?? [];
      arr.push([x, y]);
      pairPts.set(pk, arr);
    }
  }
  // [路 a, 路 b, 經度, 緯度, 所在區的索引]（點擊判定、出題範圍都只算選中的區裡面的路口）
  const crossings: [number, number, number, number, number][] = [];
  for (const [pk, pts] of pairPts) {
    const [a, b] = pk.split(',').map(Number);
    const clusters: { x: number; y: number; n: number }[] = [];
    for (const p of pts) {
      const [px, py] = toXY([p]);
      const c = clusters.find((q) => Math.hypot(q.x / q.n - px, q.y / q.n - py) < 300);
      if (c) { c.x += px; c.y += py; c.n++; } else clusters.push({ x: px, y: py, n: 1 });
    }
    for (const c of clusters) {
      const lon = Math.round((c.x / c.n / KX) * 1e5) / 1e5, lat = Math.round((c.y / c.n / KY) * 1e5) / 1e5;
      const di = districts.findIndex((d) => clippers[d.idx].inside(lon, lat));
      if (di >= 0) crossings.push([a, b, lon, lat, di]);
    }
  }
  await writeFile(path.join(OUT, 'crossings.json'), JSON.stringify(crossings));
  await writeFile(path.join(OUT, 'roads-index.json'), JSON.stringify(index));

  // 5b. 生活圈（測試）：手畫的多邊形（data/areas.json），可加「限縮區」只取那一區裡面的部分 --------
  // 道路、底層路網、交叉路口都裁切到多邊形裡；路只要有一段在裡面（合計 AREA_MIN_M 公尺以上）就算這個生活圈的題目。
  // 題目 5 題以下的生活圈剔除（列在統計裡）
  const AREA_MIN_M = 30, AREA_MIN_Q = 5;
  const areaLog: string[] = [];
  {
    const src = path.join(ROOT, 'data', 'areas.json');
    const defs: { id: string; 名稱: string; 一句說明: string; polygon: Coord[]; 限縮區?: string }[] =
      existsSync(src) ? JSON.parse(await readFile(src, 'utf8')) : [];
    const out: any[] = [];
    for (const a of defs) {
      const ring = new Float64Array(a.polygon.flat());
      const acl = makeClipper([ring]);
      const within = a.限縮區 ? districts.find((d) => d.name === a.限縮區) : undefined;
      if (a.限縮區 && !within) throw new Error(`生活圈 ${a.id}：找不到限縮區 ${a.限縮區}`);
      const clipA = (ls: Coord[][]) => { const p = acl.clip(ls); return within && p.length ? clippers[within.idx].clip(p) : p; };
      const insideA = (x: number, y: number) => acl.inside(x, y) && (!within || clippers[within.idx].inside(x, y));
      const feats: Feature<MultiLineString>[] = [];
      for (const f of simplifiedRoads) {
        const pieces = clipA(f.geometry.coordinates as Coord[][]);
        if (pieces.reduce((n, l) => n + lineLen(l), 0) < AREA_MIN_M) continue;
        feats.push({ type: 'Feature', id: f.id, properties: f.properties, geometry: { type: 'MultiLineString', coordinates: pieces } });
      }
      const name = `${a.名稱}（${a.id}）`;
      if (feats.length <= AREA_MIN_Q) { areaLog.push(`  剔除：${name} 只有 ${feats.length} 題`); continue; }
      const ids = feats.map((f) => Number(f.id));
      const idSet = new Set(ids);
      const cross = crossings.flatMap((c, i) => (idSet.has(c[0]) && idSet.has(c[1]) && insideA(c[2], c[3]) ? [i] : []));
      await writeFile(path.join(OUT, 'roads', `area-${a.id}.topo.json`),
        JSON.stringify(quantize(topology({ roads: { type: 'FeatureCollection', features: feats } } as any) as any, 1e5)));
      const [bx0, by0, bx1, by1] = acl.bbox;
      const baseLines: Coord[][] = [];
      for (const w of baseWays) {
        if (!w.coords.some(([x, y]) => x >= bx0 - 0.01 && x <= bx1 + 0.01 && y >= by0 - 0.01 && y <= by1 + 0.01)) continue;
        baseLines.push(...clipA([w.coords]));
      }
      await writeFile(path.join(OUT, 'base', `area-${a.id}.topo.json`), JSON.stringify(simplifyAll({
        net: { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: { type: 'MultiLineString', coordinates: mergeLines(baseLines) } }] },
      } as any, 3e-9, 4e4)));
      // 畫在地圖上的外框：有限縮區時取「區界 ∩ 多邊形」（Sutherland–Hodgman，多邊形要是凸的）
      const r5 = (v: number) => Math.round(v * 1e5) / 1e5;
      const outline: Coord[][] = within ? within.rings.map((r) => clipConvex(
        Array.from({ length: r.length / 2 }, (_, i) => [r[i * 2], r[i * 2 + 1]] as Coord), a.polygon, a.id)).filter((r) => r.length >= 3)
        : [a.polygon];
      const tiers = ids.map((id) => roads[id - 1].tier);
      out.push({
        id: a.id, name: a.名稱, desc: a.一句說明, ...(a.限縮區 ? { within: a.限縮區 } : {}),
        rings: outline.map((r) => r.map(([x, y]) => [r5(x), r5(y)])),
        bbox: [Math.min(...outline.flat().map((c) => c[0])), Math.min(...outline.flat().map((c) => c[1])),
          Math.max(...outline.flat().map((c) => c[0])), Math.max(...outline.flat().map((c) => c[1]))].map(r5), roads: ids, cross,
      });
      areaLog.push(`  ${a.名稱.padEnd(6, '　')} 簡單 ${String(tiers.filter((t) => t <= 1).length).padStart(3)}　普通 ${String(tiers.filter((t) => t <= 2).length).padStart(3)}　困難 ${String(ids.length).padStart(3)}　路口 ${String(cross.length).padStart(3)}`);
    }
    await writeFile(path.join(OUT, 'areas.json'), JSON.stringify(out));
  }

  // 6. 統計 -----------------------------------------------------------------
  const sizeIdx = Buffer.byteLength(JSON.stringify(index));
  const lines: string[] = [];
  const log = (s = '') => { lines.push(s); console.log(s); };
  const pad = (s: string | number, n: number) => String(s).padStart(n);
  log('');
  log('================ 統計 ================');
  log(`資料日期：${new Date().toISOString().slice(0, 10)}（Overpass 快取：${path.relative(ROOT, CACHE)}/overpass）`);
  log('');
  log('每區題數（一條路的各段合成一題；跨區的路在每個經過的區都算一次；簡單 ⊂ 普通 ⊂ 困難）：');
  for (const city of CITY_ORDER) {
    const ds = districts.filter((d) => d.city === city);
    const cityRoads = roads.filter((r) => r.districts.some((n) => ds.some((d) => d.name === n)));
    log(`【${city}】${ds.length} 區，去重後 ${cityRoads.length} 題`);
    for (const d of ds) {
      const rs = roads.filter((r) => r.districts.includes(d.name));
      const t1 = rs.filter((r) => r.tier <= 1).length, t2 = rs.filter((r) => r.tier <= 2).length;
      log(`  ${d.name.padEnd(4, '　')} 簡單 ${pad(t1, 3)}　普通 ${pad(t2, 4)}　困難 ${pad(rs.length, 4)}`);
    }
  }
  const multi = roads.filter((r) => r.districts.length > 1).length;
  const dupNames = new Map<string, number>();
  for (const r of roads) dupNames.set(r.key, (dupNames.get(r.key) ?? 0) + 1);
  log('');
  const xs = roads.filter((r) => isXway(r.name));
  log(`市區快速道路／高架道路（v1.4 新收錄，難度普通）：${xs.length} 條`);
  for (const r of xs) log(`  ${r.name}（${r.districts.join('、')}）`);
  log(`總題數（去重）：${roads.length}（簡單 ${roads.filter((r) => r.tier <= 1).length}、普通 ${roads.filter((r) => r.tier <= 2).length}、困難 ${roads.length}）`);
  log(`  交叉路口：${crossings.length} 個`);
  log('');
  log('生活圈（測試；題數 ' + 'AREA_MIN_Q'.replace('AREA_MIN_Q', String(AREA_MIN_Q)) + ' 題以下剔除）：');
  for (const l of areaLog) log(l);
  log('');
  log('永遠不考（所有模式、所有難度）：');
  for (const [why, n] of neverCount) log(`  ${why}：${n} 條`);
  log(`知名街道（overrides famous）：${famousSpec.length} 筆，題庫找到 ${famousHit.size} 筆${famousMissing.length ? '；找不到：' + famousMissing.join('、') : ''}`);
  log(`  不同路名：${dupNames.size}；同名但在不同地方（自由輸入時要選是哪裡）額外 ${roads.length - dupNames.size} 題`);
  log(`  有分段的路：${roads.filter((r) => r.segs.length).length}（共 ${roads.reduce((n, r) => n + r.segs.length, 0)} 段）`);
  log(`  跨區的路：${multi}`);
  log(`  超過 300 公尺、沒有對應 OSM 原始道路的直線（跨河硬接）：${straightWarnings} 處`);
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
  log(`  接好後不到 ${TINY_M} 公尺、沒接到任何其他路的碎線段 → 刪掉：${tinyDropped} 條 way`);
  log(`  雙線道路（分隔島兩側、慢車道）合到中心線：移動 ${dualMoved} 個點`);
  log(`  不到 ${FRAGMENT_M} 公尺的零碎小段（同區有更長的同名路，或官方這區沒有）→ 略過：${fragDropped} 段`);
  log('');
  log(`輸出檔案大小（按區切檔，只載選中的區）：題目道路 41 檔共 ${(roadBytes / 1e6).toFixed(2)} MB、底層路網 41 檔共 ${(baseBytes / 1e6).toFixed(2)} MB（縮放 13 以上才顯示）、roads-index.json ${(sizeIdx / 1e6).toFixed(2)} MB`);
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
