// 每日挑戰：用日期當亂數種子，每個人同一天的題目都一樣
import { buildPool, type GameData, type Tier } from './data';
import type { Mode } from './store';

export const DAILY_COUNT = 10;

/** 本機時間的今天（YYYY-MM-DD） */
export function today(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 字串 → 32 位元種子（FNV-1a） */
function hash(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

/** mulberry32：小而穩定的亂數產生器 */
export function seeded(seed: string): () => number {
  let a = hash(seed);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface DailySpec { date: string; mode: Mode; districts: string[]; tier: Tier }

/** 每天輪流：看名找路、看路猜名、交叉路口；範圍是台北市 12 區、普通難度 */
export function dailySpec(data: GameData, date: string): DailySpec {
  const modes: Mode[] = ['locate', 'guess', 'cross'];
  const day = Math.floor(Date.parse(date + 'T00:00:00Z') / 86400000);
  return {
    date,
    mode: modes[((day % 3) + 3) % 3],
    districts: data.districts.filter((d) => d.city === '台北市').map((d) => d.name),
    tier: 2,
  };
}

export function dailyPoolSize(data: GameData, spec: DailySpec): number {
  return buildPool(data, spec.districts, spec.tier).length;
}
