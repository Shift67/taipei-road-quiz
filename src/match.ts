import type { RoadEntry } from './data';
import { nameKey, splitSegment } from './names';

export type LookupResult =
  | { kind: 'match'; key: string; roads: RoadEntry[] }
  /** 打了有分段的基底路名（例如只打「中山北路」），或打了不存在的段 */
  | { kind: 'base'; base: string; segs: { seg: number; roads: RoadEntry[] }[]; askedSeg: number | null }
  /** 有這條路，但不在這次選的區域 */
  | { kind: 'outside' }
  | { kind: 'none' }
  | { kind: 'empty' };

/** 題庫比對器：只做正規化後的完全比對，不做模糊比對 */
export class Matcher {
  private byKey = new Map<string, RoadEntry[]>();
  private byBase = new Map<string, Map<number, RoadEntry[]>>();
  private baseName = new Map<string, string>();

  constructor(
    pool: RoadEntry[],
    private aliases: Map<string, string>,
    private allKeys: Set<string>,
  ) {
    for (const r of pool) {
      const list = this.byKey.get(r.key) ?? [];
      list.push(r);
      this.byKey.set(r.key, list);
      if (r.seg !== null) {
        const segs = this.byBase.get(r.baseKey) ?? new Map<number, RoadEntry[]>();
        const sl = segs.get(r.seg) ?? [];
        sl.push(r);
        segs.set(r.seg, sl);
        this.byBase.set(r.baseKey, segs);
        this.baseName.set(r.baseKey, r.base);
      }
    }
  }

  /** 把玩家輸入轉成 key（套用別名） */
  keyOf(input: string): string {
    const k = nameKey(input);
    return this.aliases.get(k) ?? k;
  }

  lookup(input: string): LookupResult {
    const key = this.keyOf(input);
    if (!key) return { kind: 'empty' };
    const hit = this.byKey.get(key);
    if (hit) return { kind: 'match', key, roads: hit };
    // 只打基底路名，或打了不存在的段
    const { base, seg } = splitSegment(key);
    const segs = this.byBase.get(base);
    if (segs) {
      return {
        kind: 'base',
        base: this.baseName.get(base) ?? base,
        askedSeg: seg,
        segs: [...segs].sort((a, b) => a[0] - b[0]).map(([s, roads]) => ({ seg: s, roads })),
      };
    }
    if (this.allKeys.has(key)) return { kind: 'outside' };
    return { kind: 'none' };
  }

  roadsWithKey(key: string): RoadEntry[] {
    return this.byKey.get(key) ?? [];
  }

  /** 題庫裡有幾條路同名（用來判斷題目要不要附上區名） */
  countKey(key: string): number {
    return this.byKey.get(key)?.length ?? 0;
  }
}
