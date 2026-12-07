// 首頁的雙北區域縮圖：直接點區就能選或取消；顏色深淺是自由輸入的熟練度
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

export function districtMiniMap(
  data: GameData,
  opts: {
    isSelected: (name: string) => boolean;
    onToggle: (name: string) => void;
    /** 0～1 的熟練度；null 表示沒玩過 */
    shade: (name: string) => number | null;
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

  const pathOf = (g: Polygon | MultiPolygon) => {
    const polys = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
    let d = '';
    for (const poly of polys) for (const ring of poly) {
      let last: readonly [number, number] | null = null;
      ring.forEach((p, i) => {
        const q = px(p);
        if (last && i < ring.length - 1 && Math.abs(q[0] - last[0]) + Math.abs(q[1] - last[1]) < 1.2) return;
        d += (last ? 'L' : 'M') + q[0].toFixed(1) + ' ' + q[1].toFixed(1);
        last = q;
      });
      d += 'Z';
    }
    return d;
  };

  const root = svg('svg', { class: 'mini-svg', role: 'group', 'aria-label': '點區選擇或取消' });
  const defs = svg('defs');
  const pat = svg('pattern', { id: 'mini-hatch', width: 7, height: 7, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' });
  pat.append(svg('rect', { width: 7, height: 7, fill: 'none' }), svg('line', { x1: 0, y1: 0, x2: 0, y2: 7, stroke: '#1d201d', 'stroke-width': 2.4 }));
  defs.append(pat);
  root.append(defs);
  const layer = svg('g');
  root.append(layer);
  const caption = h('div', { class: 'mini-caption' }, '點地圖上的區選擇或取消');

  const items = feats.map(({ d, f }) => {
    const g = svg('g', { class: 'mini-d', tabindex: 0, role: 'button' });
    const p = svg('path', { d: pathOf(f.geometry), 'fill-rule': 'evenodd' });
    const hatch = svg('path', { d: p.getAttribute('d')!, 'fill-rule': 'evenodd', class: 'mini-hatch', fill: 'url(#mini-hatch)' });
    const title = svg('title');
    title.textContent = d.name;
    g.append(p, hatch, title);
    const toggle = () => {
      opts.onToggle(d.name);
      caption.textContent = `${d.name}${opts.isSelected(d.name) ? ' 已選' : ' 已取消'}`;
    };
    g.addEventListener('click', toggle);
    g.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
    layer.append(g);
    return { d, g, p, hatch };
  });

  // 只看台北市（12 區很小，在雙北全圖上不好點）
  let zoomTpe = false;
  const tpe = feats.filter((x) => x.d.city === '台北市').map((x) => x.d.bbox);
  const box = (bs: number[][], pad: number) => {
    const a = px([Math.min(...bs.map((b) => b[0])), Math.max(...bs.map((b) => b[3]))]);
    const b = px([Math.max(...bs.map((b) => b[2])), Math.min(...bs.map((b) => b[1]))]);
    return `${a[0] - pad} ${a[1] - pad} ${b[0] - a[0] + pad * 2} ${b[1] - a[1] + pad * 2}`;
  };
  const vbAll = `-8 -8 1016 ${height + 16}`;
  const vbTpe = box(tpe, 10);
  const zoomBtn = h('button', { class: 'btn btn-quiet mini-zoom', type: 'button' }, '放大台北市');
  zoomBtn.addEventListener('click', () => {
    zoomTpe = !zoomTpe;
    root.setAttribute('viewBox', zoomTpe ? vbTpe : vbAll);
    zoomBtn.textContent = zoomTpe ? '看雙北全圖' : '放大台北市';
    root.classList.toggle('mini-zoomed', zoomTpe);
  });
  root.setAttribute('viewBox', vbAll);

  const update = () => {
    for (const it of items) {
      const sel = opts.isSelected(it.d.name);
      const m = opts.shade(it.d.name);
      it.p.setAttribute('class', 'mini-fill' + (sel ? ' mini-sel' : ''));
      it.p.style.fill = m === null ? '' : `rgba(10, 106, 63, ${(0.12 + 0.68 * m).toFixed(2)})`;
      it.hatch.style.display = sel ? '' : 'none';
      it.g.setAttribute('aria-pressed', String(sel));
      it.g.setAttribute('aria-label', it.d.name + (m === null ? '' : `，熟練度 ${Math.round(m * 100)}%`));
      // 選中的區畫在最上面，外框才不會被鄰區蓋住
      if (sel) layer.append(it.g);
    }
  };
  update();

  const el = h('div', { class: 'mini' }, root, h('div', { class: 'mini-foot' }, caption, zoomBtn));
  return { el, update };
}
