// 首頁的雙北區域縮圖：只負責預覽（勾的區填重點色），不能點選；可以拖曳、雙指縮放、滾輪縮放
import type { Feature, MultiPolygon, Polygon, Position } from 'geojson';
import type { GameData } from './data';
import { h } from './ui';

const NS = 'http://www.w3.org/2000/svg';
const svg = <K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}) => {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
};

export interface MiniMap {
  el: HTMLElement;
  update: () => void;
}

/** 額外畫在區上面的範圍（生活圈） */
export interface MiniShape { id: string; name: string; rings: Position[][] }

export function districtMiniMap(
  data: GameData,
  opts: {
    isSelected: (name: string) => boolean;
    shapes?: MiniShape[];
    isShapeSelected?: (id: string) => boolean;
  },
): MiniMap {
  const feats = data.districts.map((d) => ({ d, f: data.districtFeatures.get(d.name) })).filter((x) => x.f) as
    { d: GameData['districts'][number]; f: Feature<Polygon | MultiPolygon> }[];
  // 等距圓柱投影：經度乘 cos(緯度)，畫面上的形狀才不會被拉寬
  const all = feats.map((x) => x.d.bbox);
  const W = Math.min(...all.map((b) => b[0])), E = Math.max(...all.map((b) => b[2]));
  const S = Math.min(...all.map((b) => b[1])), N = Math.max(...all.map((b) => b[3]));
  const kx = Math.cos((((S + N) / 2) * Math.PI) / 180);
  const scale = 1000 / ((E - W) * kx);
  const px = (p: Position) => [(p[0] - W) * kx * scale, (N - p[1]) * scale] as const;
  const height = (N - S) * scale;

  const ringsPath = (rings: Position[][], minStep: number) => {
    let d = '';
    for (const ring of rings) {
      let last: readonly [number, number] | null = null;
      ring.forEach((p, i) => {
        const q = px(p);
        if (last && i < ring.length - 1 && Math.abs(q[0] - last[0]) + Math.abs(q[1] - last[1]) < minStep) return;
        d += (last ? 'L' : 'M') + q[0].toFixed(1) + ' ' + q[1].toFixed(1);
        last = q;
      });
      d += 'Z';
    }
    return d;
  };
  const pathOf = (g: Polygon | MultiPolygon) =>
    ringsPath((g.type === 'Polygon' ? [g.coordinates] : g.coordinates).flat(), 0.6);

  const root = svg('svg', { class: 'mini-svg', role: 'img' });
  const layer = svg('g');
  const shapeLayer = svg('g');
  root.append(layer, shapeLayer);

  const items = feats.map(({ d, f }) => {
    const p = svg('path', { d: pathOf(f.geometry), 'fill-rule': 'evenodd', class: 'mini-fill' });
    const title = svg('title');
    title.textContent = d.name;
    p.append(title);
    layer.append(p);
    return { d, p };
  });
  const shapes = (opts.shapes ?? []).map((s) => {
    const p = svg('path', { d: ringsPath(s.rings, 0), class: 'mini-shape' });
    const title = svg('title');
    title.textContent = s.name;
    p.append(title);
    shapeLayer.append(p);
    return { s, p };
  });

  // ---- 視角：拖曳、雙指縮放、滾輪 ------------------------------------------------
  const full = { x: -8, y: -8, w: 1016, h: height + 16 };
  let vb = { ...full };
  const apply = () => {
    root.setAttribute('viewBox', `${vb.x.toFixed(1)} ${vb.y.toFixed(1)} ${vb.w.toFixed(1)} ${vb.h.toFixed(1)}`);
    // 放大時線條變細，維持在螢幕上差不多粗
    root.style.setProperty('--mini-k', (vb.w / full.w).toFixed(3));
  };
  /** 把螢幕座標換成 viewBox 座標（SVG 預設 xMidYMid meet） */
  const toVB = (cx: number, cy: number) => {
    const r = root.getBoundingClientRect();
    const s = Math.min(r.width / vb.w, r.height / vb.h);
    const ox = (r.width - vb.w * s) / 2, oy = (r.height - vb.h * s) / 2;
    return { x: vb.x + (cx - r.left - ox) / s, y: vb.y + (cy - r.top - oy) / s, s };
  };
  const zoomAt = (cx: number, cy: number, factor: number) => {
    const p = toVB(cx, cy);
    const nw = Math.max(full.w / 12, Math.min(full.w, vb.w / factor));
    const f = nw / vb.w;
    vb = { x: p.x - (p.x - vb.x) * f, y: p.y - (p.y - vb.y) * f, w: nw, h: vb.h * f };
    clampVB();
    apply();
  };
  const clampVB = () => {
    vb.x = Math.max(full.x - vb.w * 0.4, Math.min(full.x + full.w - vb.w * 0.6, vb.x));
    vb.y = Math.max(full.y - vb.h * 0.4, Math.min(full.y + full.h - vb.h * 0.6, vb.y));
  };
  const pointers = new Map<number, { x: number; y: number }>();
  let pinch: { d: number } | null = null;
  root.addEventListener('pointerdown', (e) => {
    root.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    pinch = null;
  });
  root.addEventListener('pointermove', (e) => {
    const prev = pointers.get(e.pointerId);
    if (!prev) return;
    const cur = { x: e.clientX, y: e.clientY };
    if (pointers.size === 1) {
      const s = toVB(0, 0).s;
      vb.x -= (cur.x - prev.x) / s;
      vb.y -= (cur.y - prev.y) / s;
      clampVB();
      apply();
    } else if (pointers.size === 2) {
      const [a, b] = [...pointers.entries()].map(([id, p]) => (id === e.pointerId ? cur : p));
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinch && d > 0) zoomAt((a.x + b.x) / 2, (a.y + b.y) / 2, d / pinch.d);
      pinch = { d };
    }
    pointers.set(e.pointerId, cur);
  });
  const up = (e: PointerEvent) => { pointers.delete(e.pointerId); pinch = null; };
  root.addEventListener('pointerup', up);
  root.addEventListener('pointercancel', up);
  root.addEventListener('wheel', (e) => {
    e.preventDefault();
    zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.002));
  }, { passive: false });

  const tpe = feats.filter((x) => x.d.city === '台北市').map((x) => x.d.bbox);
  const tpeBox = () => {
    const a = px([Math.min(...tpe.map((b) => b[0])), Math.max(...tpe.map((b) => b[3]))]);
    const b = px([Math.max(...tpe.map((b) => b[2])), Math.min(...tpe.map((b) => b[1]))]);
    return { x: a[0] - 10, y: a[1] - 10, w: b[0] - a[0] + 20, h: b[1] - a[1] + 20 };
  };
  const btn = (label: string, fn: () => void) => h('button', { class: 'btn btn-quiet mini-zoom', type: 'button', onclick: fn }, label);
  const foot = h('div', { class: 'mini-foot' },
    h('span', { class: 'mini-caption' }, '預覽：拖曳、雙指縮放'),
    h('span', {},
      btn('看台北市', () => { vb = tpeBox(); apply(); }),
      btn('看全圖', () => { vb = { ...full }; apply(); })),
  );
  apply();

  const update = () => {
    const names: string[] = [];
    for (const it of items) {
      const sel = opts.isSelected(it.d.name);
      it.p.classList.toggle('mini-sel', sel);
      if (sel) { names.push(it.d.name); layer.append(it.p); } // 選中的畫在最上面，外框才不會被鄰區蓋住
    }
    for (const it of shapes) {
      const sel = !!opts.isShapeSelected?.(it.s.id);
      it.p.classList.toggle('mini-shape-sel', sel);
      if (sel) names.push(it.s.name);
    }
    root.setAttribute('aria-label', names.length ? `已選：${names.join('、')}` : '還沒選範圍');
  };
  update();

  const el = h('div', { class: 'mini' }, root, foot);
  return { el, update };
}
