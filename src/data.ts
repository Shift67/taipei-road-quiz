import { feature as topoFeature } from 'topojson-client';
import type { Feature, FeatureCollection, MultiLineString, MultiPolygon, Polygon } from 'geojson';
import { nameKey, numToZh } from './names';

export interface RoadEntry {
  id: number;
  name: string;
  districts: string[];
  /** 這條路有哪幾段（沒分段是空陣列）；各段合成一題 */
  segs: number[];
  en?: string;
  cls: number;
  len: number;
  /** 重要度 0～100（道路等級、長度、交叉數、公車、捷運站） */
  imp: number;
  /** 難度：1 簡單、2 普通、3 困難（簡單 ⊂ 普通 ⊂ 困難） */
  t: Tier;
  /** 市區快速道路、高架道路 */
  x?: 1;
  /** 最近的捷運站（stations 的索引；1.5 公里內才有） */
  st?: number;
  /** 比對用 key（臺→台） */
  key: string;
}

export type Tier = 1 | 2 | 3;
export const TIER_LABEL: Record<Tier, string> = { 1: '簡單', 2: '普通', 3: '困難' };

export interface Station { name: string; lon: number; lat: number }

export interface DistrictEntry {
  name: string;
  city: string;
  code: string;
  bbox: [number, number, number, number];
}

export type Bounds = [number, number, number, number];

export interface GameData {
  version: string;
  source: string;
  districts: DistrictEntry[];
  roads: RoadEntry[];
  byId: Map<number, RoadEntry>;
  /** 已載入的區的道路幾何（loadRoads 之後才有） */
  roadFeatures: Map<number, Feature<MultiLineString>>;
  districtFeatures: Map<string, Feature<Polygon | MultiPolygon>>;
  stations: Station[];
  /** alias key → 正式名稱的 key */
  aliases: Map<string, string>;
  /** 全部資料（不分選區）的路名 key，用來判斷「有這條路但不在範圍內」 */
  allKeys: Set<string>;
}

export const CITIES = ['台北市', '新北市'] as const;

export function segLabel(seg: number): string {
  return numToZh(seg) + '段';
}

/** 「一段到七段」這種說明；只有一段時寫「一段」 */
export function segRange(segs: number[]): string {
  if (!segs.length) return '';
  const contiguous = segs.every((s, i) => i === 0 || s === segs[i - 1] + 1);
  if (segs.length === 1) return segLabel(segs[0]);
  if (contiguous) return `${numToZh(segs[0])}段到${segLabel(segs[segs.length - 1])}`;
  return segs.map(segLabel).join('、');
}

/** 同名路有好幾條時，用所屬區分辨是哪一條 */
export function placeLabel(r: RoadEntry): string {
  return r.districts.join('・');
}

async function fetchJSON(url: string): Promise<any> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}：HTTP ${res.status}`);
  return res.json();
}

export async function loadData(): Promise<GameData> {
  const base = import.meta.env.BASE_URL;
  // 開站只載索引和區界（首頁縮圖要用）；道路幾何等開局時只載選中的區
  const [index, topo] = await Promise.all([
    fetchJSON(`${base}data/roads-index.json`),
    fetchJSON(`${base}data/districts.topo.json`),
  ]);
  const roads: RoadEntry[] = index.roads.map((r: any) => ({
    ...r,
    segs: r.segs ?? [],
    key: nameKey(r.name),
  }));
  const byId = new Map(roads.map((r) => [r.id, r]));
  const roadFeatures = new Map<number, Feature<MultiLineString>>();
  const distFC = topoFeature(topo, topo.objects.districts) as unknown as FeatureCollection<Polygon | MultiPolygon>;
  const districtFeatures = new Map<string, Feature<Polygon | MultiPolygon>>();
  for (const f of distFC.features) districtFeatures.set((f.properties as any).n, f);
  const aliases = new Map<string, string>();
  for (const [a, canon] of Object.entries(index.aliases as Record<string, string>)) aliases.set(nameKey(a), nameKey(canon));
  return {
    version: index.version,
    source: index.source,
    districts: index.districts,
    stations: (index.stations ?? []).map(([name, lon, lat]: [string, number, number]) => ({ name, lon, lat })),
    roads,
    byId,
    roadFeatures,
    districtFeatures,
    aliases,
    allKeys: new Set(roads.map((r) => r.key)),
  };
}

const roadFiles = new Map<string, Promise<void>>();
/** 每區裁切好的道路：區碼 → 路 id → 線 */
const roadPieces = new Map<string, Map<number, number[][][]>>();

/**
 * 載入這些區的道路（每區一個檔，載過就不再載），再把選中的區的部分拼起來放進 roadFeatures。
 * 每區的檔已經裁切到區界裡面，所以只會畫出選中範圍內的路段；相鄰兩區切在同一條邊界上，拼起來是連續的。
 */
export async function loadRoads(data: GameData, districtNames: string[]): Promise<void> {
  const base = import.meta.env.BASE_URL;
  const ds = data.districts.filter((d) => districtNames.includes(d.name));
  await Promise.all(ds.map((d) => {
    let p = roadFiles.get(d.code);
    if (!p) {
      p = fetchJSON(`${base}data/roads/${d.code}.topo.json`).then((topo) => {
        const fc = topoFeature(topo, topo.objects.roads) as unknown as FeatureCollection<MultiLineString>;
        roadPieces.set(d.code, new Map(fc.features.map((f) => [Number(f.id), f.geometry.coordinates])));
      }).catch((e) => { roadFiles.delete(d.code); throw e; });
      roadFiles.set(d.code, p);
    }
    return p;
  }));
  const lines = new Map<number, number[][][]>();
  for (const d of ds) for (const [id, ls] of roadPieces.get(d.code) ?? []) {
    const cur = lines.get(id);
    if (cur) cur.push(...ls); else lines.set(id, ls.slice());
  }
  data.roadFeatures = new Map([...lines].map(([id, coordinates]) => [id, {
    type: 'Feature', id, properties: { c: data.byId.get(id)?.cls ?? 0 }, geometry: { type: 'MultiLineString', coordinates },
  } as Feature<MultiLineString>]));
  boundsCache.clear();
}

/** 這些區的底層路網（只是背景，載不到的區就略過） */
export async function loadBaseNet(data: GameData, districtNames: string[]): Promise<FeatureCollection<MultiLineString>> {
  const base = import.meta.env.BASE_URL;
  const parts = await Promise.all(data.districts.filter((d) => districtNames.includes(d.name)).map(async (d) => {
    try {
      const topo = await fetchJSON(`${base}data/base/${d.code}.topo.json`);
      return (topoFeature(topo, topo.objects.net) as unknown as FeatureCollection<MultiLineString>).features;
    } catch { return []; }
  }));
  return { type: 'FeatureCollection', features: parts.flat() };
}

const boundsCache = new Map<number, Bounds>();
export function roadBounds(data: GameData, id: number): Bounds {
  let b = boundsCache.get(id);
  if (b) return b;
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  const f = data.roadFeatures.get(id);
  if (f) for (const line of f.geometry.coordinates) for (const [x, y] of line) {
    if (x < w) w = x; if (x > e) e = x; if (y < s) s = y; if (y > n) n = y;
  }
  b = [w, s, e, n];
  boundsCache.set(id, b);
  return b;
}

export function unionBounds(list: Bounds[]): Bounds {
  return list.reduce<Bounds>(
    (a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])],
    [Infinity, Infinity, -Infinity, -Infinity],
  );
}

export function districtBounds(data: GameData, names: string[]): Bounds {
  return unionBounds(data.districts.filter((d) => names.includes(d.name)).map((d) => d.bbox));
}

/** 選中的區＋難度 → 題庫（跨區的路只算一次） */
export function buildPool(data: GameData, districtNames: string[], tier: Tier = 3): RoadEntry[] {
  const set = new Set(districtNames);
  return data.roads.filter((r) => r.t <= tier && r.districts.some((d) => set.has(d)));
}

// ---- 交叉路口 ---------------------------------------------------------------

/** 兩條題目道路交會的地方（d：所在區在 districts 的索引） */
export interface Crossing { a: number; b: number; lon: number; lat: number; d: number }

let crossingsP: Promise<Crossing[]> | null = null;
/** 交叉路口資料（只有玩交叉路口時才載入） */
export function loadCrossings(): Promise<Crossing[]> {
  crossingsP ??= fetchJSON(`${import.meta.env.BASE_URL}data/crossings.json`)
    .then((rows: [number, number, number, number, number][]) => rows.map(([a, b, lon, lat, d]) => ({ a, b, lon, lat, d })))
    .catch((e) => { crossingsP = null; throw e; });
  return crossingsP;
}

/**
 * 交叉路口題庫：兩條路都在難度內、而且路口在選中的區裡。
 * 同一對路名（例如很多地方都有中正路和中山路交叉）只出一題，回傳 crossings 的索引，依重要度由高到低。
 */
export function buildCrossingPool(data: GameData, crossings: Crossing[], districtNames: string[], tier: Tier): number[] {
  const set = new Set(districtNames);
  const best = new Map<string, { i: number; imp: number }>();
  crossings.forEach((c, i) => {
    const ra = data.byId.get(c.a), rb = data.byId.get(c.b);
    if (!ra || !rb || ra.t > tier || rb.t > tier || ra.key === rb.key) return;
    // 路口本身要在選的範圍裡（範圍外的路不畫，路口也看不到）
    if (!set.has(data.districts[c.d]?.name)) return;
    const k = [ra.key, rb.key].sort().join('×');
    const imp = Math.min(ra.imp, rb.imp);
    const cur = best.get(k);
    if (!cur || imp > cur.imp) best.set(k, { i, imp });
  });
  return [...best.values()].sort((x, y) => y.imp - x.imp || x.i - y.i).map((x) => x.i);
}

/** 交叉路口的重要度：兩條路裡比較冷門的那條 */
export function crossingImp(data: GameData, c: Crossing): number {
  return Math.min(data.byId.get(c.a)?.imp ?? 0, data.byId.get(c.b)?.imp ?? 0);
}
