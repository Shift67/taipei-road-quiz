import type { RoadEntry } from './data';
import { nameKey, splitSegment } from './names';

export type LookupResult =
  /**
   * 打中了一個路名。一條路的各段是同一題，打不打段號都可以。
   * roads：這次題庫裡叫這個名字的路（不同地方的同名路會有好幾條）；
   * 有打段號、而且只有部分地方的路有這一段時，只留那些。
   */
  | { kind: 'match'; key: string; name: string; roads: RoadEntry[] }
  /** 有這條路，但不在這次選的區域 */
  | { kind: 'outside' }
  | { kind: 'none' }
  | { kind: 'empty' };

/** 題庫比對器：只做正規化後的完全比對，不做模糊比對 */
export class Matcher {
  private byKey = new Map<string, RoadEntry[]>();

  constructor(
    pool: RoadEntry[],
    private aliases: Map<string, string>,
    private allKeys: Set<string>,
  ) {
    for (const r of pool) {
      const list = this.byKey.get(r.key) ?? [];
      list.push(r);
      this.byKey.set(r.key, list);
    }
  }

  /** 把玩家輸入轉成路名 key：正規化、套用別名、去掉段號 */
  keyOf(input: string): string {
    const k = nameKey(input);
    const a = this.aliases.get(k) ?? k;
    const { base } = splitSegment(a);
    return this.aliases.get(base) ?? base;
  }

  lookup(input: string): LookupResult {
    const key = this.keyOf(input);
    if (!key) return { kind: 'empty' };
    const hit = this.byKey.get(key);
    if (hit) {
      // 打了段號：如果只有某些地方的同名路有這一段，就能直接知道是哪一條
      const { seg } = splitSegment(nameKey(input));
      const withSeg = seg === null ? [] : hit.filter((r) => r.segs.includes(seg));
      const roads = withSeg.length ? withSeg : hit;
      return { kind: 'match', key, name: hit[0].name, roads };
    }
    if (this.allKeys.has(key)) return { kind: 'outside' };
    return { kind: 'none' };
  }

  roadsWithKey(key: string): RoadEntry[] {
    return this.byKey.get(key) ?? [];
  }

  /** 題庫裡有幾條路同名（不同地方） */
  countKey(key: string): number {
    return this.byKey.get(key)?.length ?? 0;
  }
}
