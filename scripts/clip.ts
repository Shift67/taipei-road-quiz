/**
 * 把線裁切到多邊形裡面（區界、生活圈）。
 *
 * 做法：每一段線和多邊形的每一條邊求交點，在交點把線切開；切開後每一小段用中點判斷在裡面還是外面。
 * 相鄰兩區共用同一條邊界，同一段路在兩邊算出來的交點一樣，所以兩區一起選時路是連續的。
 */
type Coord = [number, number];

const CELL = 0.004; // 邊的格網索引，約 400 公尺

export interface Clipper {
  /** 裁切：只留多邊形裡面的部分 */
  clip(lines: Coord[][]): Coord[][];
  /** 寬鬆裁切：多邊形裡面，或離邊界 tolM 公尺內的部分（沿區界的路用） */
  clipNear(lines: Coord[][], tolM: number): Coord[][];
  inside(x: number, y: number): boolean;
  bbox: [number, number, number, number];
}

const LAT0 = 25.05;
const KX = 111320 * Math.cos((LAT0 * Math.PI) / 180);
const KY = 110574;

/** rings：外環和內環都放一起（偶奇規則），每個環是 [x0, y0, x1, y1, …] */
export function makeClipper(rings: Float64Array[]): Clipper {
  let minx = Infinity, miny = Infinity, maxx = -Infinity, maxy = -Infinity;
  const edges: number[] = []; // ax, ay, bx, by
  for (const r of rings) {
    const n = r.length / 2;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const ax = r[i * 2], ay = r[i * 2 + 1], bx = r[j * 2], by = r[j * 2 + 1];
      if (ax === bx && ay === by) continue;
      edges.push(ax, ay, bx, by);
      minx = Math.min(minx, ax); maxx = Math.max(maxx, ax); miny = Math.min(miny, ay); maxy = Math.max(maxy, ay);
    }
  }
  const grid = new Map<string, number[]>();
  for (let e = 0; e < edges.length; e += 4) {
    const x0 = Math.floor(Math.min(edges[e], edges[e + 2]) / CELL), x1 = Math.floor(Math.max(edges[e], edges[e + 2]) / CELL);
    const y0 = Math.floor(Math.min(edges[e + 1], edges[e + 3]) / CELL), y1 = Math.floor(Math.max(edges[e + 1], edges[e + 3]) / CELL);
    for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
      const k = `${cx},${cy}`;
      const a = grid.get(k);
      if (a) a.push(e); else grid.set(k, [e]);
    }
  }
  const edgesNear = (x0: number, y0: number, x1: number, y1: number): Set<number> => {
    const out = new Set<number>();
    for (let cx = Math.floor(Math.min(x0, x1) / CELL); cx <= Math.floor(Math.max(x0, x1) / CELL); cx++)
      for (let cy = Math.floor(Math.min(y0, y1) / CELL); cy <= Math.floor(Math.max(y0, y1) / CELL); cy++)
        for (const e of grid.get(`${cx},${cy}`) ?? []) out.add(e);
    return out;
  };

  const inside = (x: number, y: number): boolean => {
    if (x < minx || x > maxx || y < miny || y > maxy) return false;
    let c = false;
    for (const r of rings) {
      const n = r.length / 2;
      for (let i = 0, j = n - 1; i < n; j = i++) {
        const xi = r[i * 2], yi = r[i * 2 + 1], xj = r[j * 2], yj = r[j * 2 + 1];
        if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
      }
    }
    return c;
  };

  /** 線段 p→q 和邊的交點參數 t（0～1，不含端點） */
  const cuts = (px: number, py: number, qx: number, qy: number): number[] => {
    const ts: number[] = [];
    const rx = qx - px, ry = qy - py;
    for (const e of edgesNear(px, py, qx, qy)) {
      const ax = edges[e], ay = edges[e + 1], sx = edges[e + 2] - ax, sy = edges[e + 3] - ay;
      const den = rx * sy - ry * sx;
      if (den === 0) continue;
      const t = ((ax - px) * sy - (ay - py) * sx) / den;
      const u = ((ax - px) * ry - (ay - py) * rx) / den;
      if (t > 1e-12 && t < 1 - 1e-12 && u >= 0 && u <= 1) ts.push(t);
    }
    return ts.sort((a, b) => a - b);
  };

  // exact：只有在交點才可能進出，沒有交點的線段沿用上一段的判斷（快很多）
  const run = (lines: Coord[][], keep: (x: number, y: number) => boolean, splitAll: (p: Coord, q: Coord) => number[], exact = false) => {
    const out: Coord[][] = [];
    for (const line of lines) {
      let cur: Coord[] = [];
      let state: boolean | null = null;
      const flush = () => { if (cur.length >= 2) out.push(cur); cur = []; };
      for (let i = 1; i < line.length; i++) {
        const p = line[i - 1], q = line[i];
        const inner = splitAll(p, q);
        if (exact && !inner.length && state !== null) {
          if (state) { if (!cur.length) cur.push(p); cur.push(q); }
          continue;
        }
        const ts = [0, ...inner, 1];
        for (let k = 1; k < ts.length; k++) {
          const t0 = ts[k - 1], t1 = ts[k];
          if (t1 - t0 < 1e-12) continue;
          const tm = (t0 + t1) / 2;
          const a: Coord = t0 === 0 ? p : [p[0] + (q[0] - p[0]) * t0, p[1] + (q[1] - p[1]) * t0];
          const b: Coord = t1 === 1 ? q : [p[0] + (q[0] - p[0]) * t1, p[1] + (q[1] - p[1]) * t1];
          state = keep(p[0] + (q[0] - p[0]) * tm, p[1] + (q[1] - p[1]) * tm);
          if (state) {
            if (!cur.length) cur.push(a);
            cur.push(b);
          } else flush();
        }
      }
      flush();
    }
    return out;
  };

  const bboxHit = (lines: Coord[][], pad: number) => lines.some((l) => l.some(([x, y]) =>
    x >= minx - pad && x <= maxx + pad && y >= miny - pad && y <= maxy + pad));

  return {
    bbox: [minx, miny, maxx, maxy],
    inside,
    clip(lines) {
      if (!bboxHit(lines, 0.01)) return [];
      return run(lines, inside, (p, q) => cuts(p[0], p[1], q[0], q[1]), true);
    },
    clipNear(lines, tolM) {
      const pad = tolM / KY;
      if (!bboxHit(lines, pad + 0.01)) return [];
      const distOk = (x: number, y: number) => {
        if (inside(x, y)) return true;
        for (const e of edgesNear(x - pad * 1.2, y - pad, x + pad * 1.2, y + pad)) {
          const ax = (edges[e] - x) * KX, ay = (edges[e + 1] - y) * KY, bx = (edges[e + 2] - x) * KX, by = (edges[e + 3] - y) * KY;
          const sx = bx - ax, sy = by - ay, l2 = sx * sx + sy * sy;
          const t = l2 ? Math.max(0, Math.min(1, (-ax * sx - ay * sy) / l2)) : 0;
          if (Math.hypot(ax + t * sx, ay + t * sy) <= tolM) return true;
        }
        return false;
      };
      // 每 10 公尺切一刀，逐段判斷
      return run(lines, distOk, (p, q) => {
        const L = Math.hypot((q[0] - p[0]) * KX, (q[1] - p[1]) * KY);
        const n = Math.ceil(L / 10);
        return Array.from({ length: Math.max(0, n - 1) }, (_, i) => (i + 1) / n);
      });
    },
  };
}
