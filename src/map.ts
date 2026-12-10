import { Map as MLMap, Marker, Popup, setWorkerUrl, type GeoJSONSource, type ExpressionSpecification } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import 'maplibre-gl/dist/maplibre-gl.css';
import type { Feature, FeatureCollection, MultiLineString } from 'geojson';
import { loadBaseNet, rangeFeatures, roadBounds, unionBounds, districtBounds, type Bounds, type GameData } from './data';

setWorkerUrl(workerUrl);

// 地圖配色：只有路牌綠是重點色，其他都是中性灰
// 背景色＝河面、海面、沒勾的區；勾選的區只多一層極淡的填色和細虛線區界
export const COLORS = {
  outside: '#eceeeb',
  districtFill: '#f8f9f7',
  districtLine: '#a7aba7',
  net: '#dcdfdb',
  missed: '#d9480f',
  road: '#b3b7b3',
  roadMajor: '#9fa49f',
  answered: '#0a6a3f',
  ink: '#1f2422',
  /** 答錯：你打的、你點到的路，紅色 */
  wrong: '#d0021b',
};

export type FocusKind = 'target' | 'correct' | 'wrong';

const EMPTY: FeatureCollection = { type: 'FeatureCollection', features: [] };

/** 線寬跟著縮放變：縮小時細到不會糊成一團，放大時看得清楚 */
type Num = number | ExpressionSpecification;
function widthExpr(scale: Num, add: Num = 0): ExpressionSpecification {
  const w = (minor: number, major: number): ExpressionSpecification =>
    ['+', add, ['*', scale, ['match', ['get', 'c'], 3, major, 2, (minor + major) / 2 + 0.1, 1, minor + 0.15, minor]]];
  return ['interpolate', ['exponential', 1.6], ['zoom'], 9, w(0.2, 0.7), 12, w(0.5, 1.3), 14, w(1.2, 2.4), 16, w(2.6, 5), 18, w(7, 12)];
}

export class QuizMap {
  map: MLMap;
  private data: GameData;
  private ready: Promise<void>;
  private poolIds: number[] = [];
  /** 每條路的狀態（答對、沒答到）自己記一份：WebGL 重建時 MapLibre 會把 feature state 弄丟，要補回去 */
  private states = new Map<number, { answered?: boolean; missed?: boolean }>();
  private districtNames: string[] = [];
  private flashTimer = 0;

  constructor(container: HTMLElement, data: GameData) {
    this.data = data;
    this.map = new MLMap({
      container,
      // 不載入任何底圖圖磚（底圖一定有路名），只有純色背景，也沒有 glyphs，所以交卷前畫不出任何文字
      style: {
        version: 8,
        sources: {},
        layers: [{ id: 'bg', type: 'background', paint: { 'background-color': COLORS.outside } }],
      },
      bounds: [121.28, 24.67, 122.02, 25.31],
      minZoom: 8,
      maxZoom: 18.5,
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
      renderWorldCopies: false,
      attributionControl: { customAttribution: '道路 © OpenStreetMap contributors｜區界 內政部' },
      fadeDuration: 0,
      // 交卷後的路名：中文用系統字型在本機畫，glyphs 只處理英數
      localIdeographFontFamily: "'PingFang TC', 'Noto Sans TC', 'Microsoft JhengHei', 'Noto Sans CJK TC', sans-serif",
    });
    // 開發時給自動測試用（正式版沒有）
    if (import.meta.env.DEV) (window as unknown as { __map: MLMap }).__map = this.map;
    this.map.touchZoomRotate.disableRotation();
    this.map.keyboard.disable();
    // iPad、手機睡太久，瀏覽器會收掉 WebGL；MapLibre 重建時道路還在，但答對的綠線（feature state）會不見。
    // 重建後、以及之後第一次畫完時，把記著的狀態補回去
    this.map.on('webglcontextrestored', () => {
      this.reapplyStates();
      this.map.once('idle', () => this.reapplyStates());
    });
    this.ready = new Promise((resolve) => this.map.once('load', () => {
      this.setupLayers();
      // 窄螢幕的資料來源先收成「i」按鈕，不要壓到下面的路名牌
      container.querySelector('.maplibregl-ctrl-attrib.maplibregl-compact')?.classList.remove('maplibregl-compact-show');
      resolve();
    }));
  }

  whenReady() { return this.ready; }

  private setupLayers() {
    const m = this.map;
    m.addSource('districts', { type: 'geojson', data: EMPTY });
    m.addSource('roads', { type: 'geojson', data: EMPTY, tolerance: 0.3 });
    m.addSource('focus', { type: 'geojson', data: EMPTY });
    m.addSource('flash', { type: 'geojson', data: EMPTY });

    m.addSource('net', { type: 'geojson', data: EMPTY, tolerance: 0.4 });
    m.addLayer({ id: 'district-fill', type: 'fill', source: 'districts', paint: { 'fill-color': COLORS.districtFill } });
    // 底層路網：所有道路（含巷弄、沒名字的）極淡細線，不可點、不算題目；縮放 13 以上才畫，手機才不會卡
    m.addLayer({
      id: 'net', type: 'line', source: 'net', minzoom: 13,
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': COLORS.net, 'line-width': ['interpolate', ['exponential', 1.6], ['zoom'], 13, 0.5, 16, 1.6, 18, 4] },
    });
    m.addLayer({
      id: 'district-line', type: 'line', source: 'districts',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': COLORS.districtLine, 'line-width': ['interpolate', ['linear'], ['zoom'], 9, 0.5, 14, 1.1], 'line-dasharray': [3, 2] },
    });
    // 所有題目道路：很淡的灰線
    m.addLayer({
      id: 'roads-base', type: 'line', source: 'roads',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': ['case', ['>=', ['get', 'c'], 2], COLORS.roadMajor, COLORS.road],
        'line-width': widthExpr(1),
        'line-opacity': ['interpolate', ['linear'], ['zoom'], 9, ['match', ['get', 'c'], 3, 0.9, 2, 0.75, 0.45], 13, 1],
      },
    });
    // 已答：綠色實線；沒答到：橘紅虛線（色盲也分得出來）。用 feature-state 控制，畫在灰線上面
    m.addLayer({
      id: 'roads-missed', type: 'line', source: 'roads',
      layout: { 'line-cap': 'butt', 'line-join': 'round' },
      paint: {
        'line-color': COLORS.missed,
        'line-width': widthExpr(1.5, 0.8),
        'line-dasharray': [2, 1.4],
        'line-opacity': ['case',
          ['boolean', ['feature-state', 'answered'], false], 0,
          ['boolean', ['feature-state', 'missed'], false], 0.95,
          0],
      },
    });
    m.addLayer({
      id: 'roads-state', type: 'line', source: 'roads',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        'line-color': COLORS.answered,
        'line-width': widthExpr(1.5, 0.8),
        'line-opacity': ['case', ['boolean', ['feature-state', 'answered'], false], 1, 0],
      },
    });
    // 答對時亮一下（只在事件發生時）
    m.addLayer({
      id: 'flash', type: 'line', source: 'flash',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': COLORS.answered, 'line-width': 4, 'line-opacity': 0 },
    });
    // 目前題目／正確答案／你點到的路
    m.addLayer({
      id: 'focus-casing', type: 'line', source: 'focus',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#ffffff', 'line-width': widthExpr(1.8, 5) },
    });
    m.addLayer({
      id: 'focus-line', type: 'line', source: 'focus',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: {
        // 正確答案綠色、你打錯／點錯的路紅色（旁邊另外用紅字寫路名）、題目深灰
        'line-color': ['match', ['get', 'k'], 'correct', COLORS.answered, 'wrong', COLORS.wrong, COLORS.ink],
        'line-width': widthExpr(1.8, 2.4),
      },
    });
  }

  /** 底層路網：每區一個檔，地圖好了才載，不拖慢開局 */
  private netKey = '';
  private async loadNet(districtNames: string[]) {
    const key = [...districtNames].sort().join(',');
    if (key === this.netKey) return;
    this.netKey = key;
    const fc = await loadBaseNet(this.data, districtNames);
    if (this.netKey === key) (this.map.getSource('net') as GeoJSONSource | undefined)?.setData(fc);
  }

  /**
   * 交卷後：每條題目道路直接在線上顯示路名。只有這時候才設定 glyphs、加文字圖層，
   * 交卷前地圖上不會有任何文字。縮小時先藏次要道路的名字。
   */
  showLabels() {
    const m = this.map;
    if (m.getLayer('labels-0')) return;
    const base = new URL(import.meta.env.BASE_URL, location.href).href;
    m.setGlyphs(base + 'fonts/{fontstack}/{range}.pbf');
    const tiers: [string, ExpressionSpecification, number][] = [
      ['labels-0', ['>=', ['get', 'c'], 2], 10.5],
      ['labels-1', ['==', ['get', 'c'], 1], 13],
      ['labels-2', ['==', ['get', 'c'], 0], 14.2],
    ];
    for (const [id, filter, minzoom] of tiers) {
      m.addLayer({
        id, type: 'symbol', source: 'roads', filter, minzoom,
        layout: {
          'symbol-placement': 'line',
          'text-field': ['get', 'n'],
          'text-font': ['sans'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 11, 11, 16, 14, 18, 16],
          'text-letter-spacing': 0.08,
          'text-max-angle': 35,
          'symbol-spacing': 280,
          'text-padding': 6,
          'symbol-sort-key': ['-', 3, ['get', 'c']],
        },
        paint: {
          'text-color': ['case',
            ['boolean', ['feature-state', 'answered'], false], COLORS.answered,
            ['boolean', ['feature-state', 'missed'], false], COLORS.missed,
            COLORS.ink],
          'text-halo-color': '#ffffff',
          'text-halo-width': 1.6,
        },
      });
    }
  }

  // ---- 捷運路網圖（輔助用，不影響成績） -------------------------------------------
  private mrtLoaded: Promise<void> | null = null;
  async showMrt(on: boolean) {
    await this.ready;
    const m = this.map;
    if (on && !this.mrtLoaded) {
      this.mrtLoaded = (async () => {
        const res = await fetch(`${import.meta.env.BASE_URL}data/mrt.json`);
        if (!res.ok) throw new Error('mrt.json');
        const lines: { n: string; c: string; g: number[][][] }[] = await res.json();
        const base = new URL(import.meta.env.BASE_URL, location.href).href;
        m.setGlyphs(base + 'fonts/{fontstack}/{range}.pbf');
        m.addSource('mrt-lines', { type: 'geojson', data: {
          type: 'FeatureCollection',
          features: lines.map((l) => ({ type: 'Feature', properties: { c: l.c, n: l.n }, geometry: { type: 'MultiLineString', coordinates: l.g } })),
        } });
        m.addSource('mrt-st', { type: 'geojson', data: {
          type: 'FeatureCollection',
          features: this.data.stations.map((st) => ({ type: 'Feature', properties: { n: st.name.replace(/站$/, '') }, geometry: { type: 'Point', coordinates: [st.lon, st.lat] } })),
        } });
        // 線畫在題目道路下面，答對、答錯的線不會被蓋住；站點和站名在上面
        m.addLayer({
          id: 'mrt-line', type: 'line', source: 'mrt-lines', layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: { 'line-color': ['get', 'c'], 'line-width': ['interpolate', ['linear'], ['zoom'], 10, 2, 15, 4], 'line-opacity': 0.8 },
        }, 'roads-base');
        m.addLayer({
          id: 'mrt-st', type: 'circle', source: 'mrt-st',
          paint: {
            'circle-radius': ['interpolate', ['linear'], ['zoom'], 10, 2.5, 15, 5],
            'circle-color': '#ffffff', 'circle-stroke-color': COLORS.ink, 'circle-stroke-width': 1.4,
          },
        }, 'flash');
        m.addLayer({
          id: 'mrt-st-label', type: 'symbol', source: 'mrt-st', minzoom: 11.5,
          layout: {
            'text-field': ['get', 'n'], 'text-font': ['sans'], 'text-size': 11,
            'text-offset': [0, 0.9], 'text-anchor': 'top', 'text-padding': 4,
          },
          paint: { 'text-color': '#4a504d', 'text-halo-color': '#ffffff', 'text-halo-width': 1.4 },
        }, 'flash');
      })().catch((e) => { this.mrtLoaded = null; throw e; });
    }
    if (this.mrtLoaded) {
      try { await this.mrtLoaded; } catch { return; }
      for (const id of ['mrt-line', 'mrt-st', 'mrt-st-label']) m.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
    }
  }

  private popup: Popup | null = null;
  /** 交卷後點路跳出的小卡 */
  showCard(lngLat: [number, number], el: HTMLElement) {
    this.popup?.remove();
    this.popup = new Popup({ closeButton: true, maxWidth: '260px', className: 'road-card' }).setLngLat(lngLat).setDOMContent(el).addTo(this.map);
  }

  /** 設定這一局的區域與題目道路 */
  async setPool(districtNames: string[], ids: number[]) {
    await this.ready;
    this.districtNames = districtNames;
    this.poolIds = ids;
    void this.loadNet(districtNames);
    const dfs = rangeFeatures(this.data, districtNames) as Feature[];
    (this.map.getSource('districts') as GeoJSONSource).setData({ type: 'FeatureCollection', features: dfs });
    const rfs = ids.flatMap((id) => {
      const f = this.data.roadFeatures.get(id);
      // n：交卷後的路名圖層用（交卷前沒有文字圖層，不會畫出來）
      return f ? [{ ...f, properties: { ...f.properties, n: this.data.byId.get(id)?.name ?? '' } }] : [];
    }) as Feature<MultiLineString>[];
    (this.map.getSource('roads') as GeoJSONSource).setData({ type: 'FeatureCollection', features: rfs });
    this.clearStates();
    this.focus([]);
  }

  setState(ids: Iterable<number>, key: 'answered' | 'missed', on = true) {
    for (const id of ids) {
      this.map.setFeatureState({ source: 'roads', id }, { [key]: on });
      this.states.set(id, { ...this.states.get(id), [key]: on });
    }
  }

  clearStates() {
    this.states.clear();
    if (!this.map.getSource('roads')) return;
    this.map.removeFeatureState({ source: 'roads' });
  }

  /** 把記著的狀態重新套到地圖上 */
  private reapplyStates() {
    if (!this.map.getSource('roads')) return;
    for (const [id, st] of this.states) this.map.setFeatureState({ source: 'roads', id }, st);
    this.map.triggerRepaint();
  }

  focus(items: { id: number; kind: FocusKind }[]) {
    const src = this.map.getSource('focus') as GeoJSONSource | undefined;
    if (!src) return;
    const features = items.flatMap(({ id, kind }) => {
      const f = this.data.roadFeatures.get(id);
      return f ? [{ ...f, properties: { ...f.properties, k: kind } }] : [];
    });
    src.setData({ type: 'FeatureCollection', features });
  }

  private markers: Record<string, Marker> = {};
  /** 交叉路口：你點的位置（pick）、正確的路口（answer）、你點到的別的路口（wrong，紅點）。傳 null 移除 */
  setMarker(kind: 'pick' | 'answer' | 'wrong', lngLat: [number, number] | null) {
    this.markers[kind]?.remove();
    delete this.markers[kind];
    if (!lngLat) return;
    const el = document.createElement('div');
    el.className = `xmark xmark-${kind}`;
    this.markers[kind] = new Marker({ element: el }).setLngLat(lngLat).addTo(this.map);
  }

  private tags: Marker[] = [];
  /** 地圖上的紅字標籤（答錯時寫出你打的、你點到的路名）。傳空陣列清掉 */
  setTags(list: { lngLat: [number, number]; text: string }[]) {
    for (const t of this.tags) t.remove();
    this.tags = list.map(({ lngLat, text }) => {
      const el = document.createElement('div');
      el.className = 'map-tag';
      el.textContent = text;
      return new Marker({ element: el, anchor: 'bottom', offset: [0, -10] }).setLngLat(lngLat).addTo(this.map);
    });
  }

  /** 一條路上適合放標籤的點：最長那段線的中間 */
  roadMidpoint(id: number): [number, number] | null {
    const f = this.data.roadFeatures.get(id);
    if (!f) return null;
    let best: number[][] = [];
    for (const l of f.geometry.coordinates) if (l.length > best.length) best = l;
    const p = best[Math.floor(best.length / 2)];
    return p ? [p[0], p[1]] : null;
  }

  /** 經緯度 → 畫面座標 */
  project(lngLat: [number, number]): { x: number; y: number } {
    return this.map.project(lngLat);
  }

  /** 剛答對的路閃一下：線寬放大再縮回，1 秒後變回一般已答狀態 */
  flash(ids: number[]) {
    const src = this.map.getSource('flash') as GeoJSONSource | undefined;
    if (!src || !ids.length) return;
    const features = ids.map((id) => this.data.roadFeatures.get(id)).filter(Boolean) as Feature[];
    src.setData({ type: 'FeatureCollection', features });
    cancelAnimationFrame(this.flashTimer);
    const t0 = performance.now();
    const D = 1000;
    const step = (t: number) => {
      const p = Math.min(1, (t - t0) / D);
      const z = this.map.getZoom();
      const w0 = Math.max(2, Math.min(8, (z - 9) * 0.6 + 2));
      this.map.setPaintProperty('flash', 'line-width', w0 + 9 * Math.sin(Math.PI * Math.min(1, p * 1.25)));
      this.map.setPaintProperty('flash', 'line-opacity', p < 0.8 ? 1 : (1 - p) / 0.2);
      if (p < 1) this.flashTimer = requestAnimationFrame(step);
      else src.setData(EMPTY);
    };
    this.flashTimer = requestAnimationFrame(step);
  }

  /**
   * 飛到一條路（0.6 秒內）。pad 是四邊要留的螢幕像素：
   * 下面要扣掉鍵盤、輸入列、路名牌擋住的高度，路才會落在看得到的地方。
   */
  flyToRoad(id: number, pad: { top: number; bottom: number; left: number; right: number }) {
    this.flyToRoads([id], pad);
  }

  /** 飛到這幾條路（同名路複選時一次框住全部） */
  flyToRoads(ids: number[], pad: { top: number; bottom: number; left: number; right: number }) {
    const b = unionBounds(ids.map((id) => roadBounds(this.data, id)));
    if (!isFinite(b[0])) return;
    const c = this.map.getContainer();
    const p = { ...pad };
    // 留白太大（畫面很小）時等比例縮小，至少留 40px 給路
    const sx = (c.clientWidth - 40) / Math.max(1, p.left + p.right);
    const sy = (c.clientHeight - 40) / Math.max(1, p.top + p.bottom);
    if (sx < 1) { p.left *= sx; p.right *= sx; }
    if (sy < 1) { p.top *= sy; p.bottom *= sy; }
    this.map.fitBounds([[b[0], b[1]], [b[2], b[3]]], { padding: p, maxZoom: 16, duration: 600, essential: true });
  }

  private padding(extra = 0) {
    const c = this.map.getContainer();
    const base = Math.min(48, Math.round(Math.min(c.clientWidth, c.clientHeight) * 0.08));
    return base + extra;
  }

  fitBounds(b: Bounds, opts: { animate?: boolean; maxZoom?: number; context?: number } = {}) {
    if (!isFinite(b[0])) return;
    const c = this.map.getContainer();
    // context：路的四周各留多少比例的畫面，讓附近的路當參考
    const ctx = opts.context ?? 0;
    const base = this.padding();
    const px = Math.max(base, Math.round(c.clientWidth * ctx));
    const py = Math.max(base, Math.round(c.clientHeight * ctx));
    const opt = {
      padding: { top: py, bottom: py, left: px, right: px },
      maxZoom: opts.maxZoom ?? 16,
      duration: opts.animate ? 1100 : 0,
      essential: true,
    };
    // 畫面太小（手機鍵盤開著）時 padding 會超過容器，改用較小的留白
    if (px * 2 >= c.clientWidth - 20 || py * 2 >= c.clientHeight - 20) {
      opt.padding = { top: base, bottom: base, left: base, right: base };
    }
    this.map.fitBounds([[b[0], b[1]], [b[2], b[3]]], opt);
  }

  fitAll(animate = false) {
    this.fitBounds(districtBounds(this.data, this.districtNames), { animate, maxZoom: 15 });
  }

  fitRoads(ids: number[], opts: { animate?: boolean; maxZoom?: number; context?: number } = {}) {
    if (!ids.length) return;
    this.fitBounds(unionBounds(ids.map((id) => roadBounds(this.data, id))), opts);
  }

  /**
   * 找點擊位置附近最近的題目道路。tolerance 是螢幕像素，
   * 所以縮放時自動換算成對應的實際距離。
   */
  nearestRoad(x: number, y: number, tolerance: number): { id: number; dist: number } | null {
    const feats = this.map.queryRenderedFeatures(
      [[x - tolerance, y - tolerance], [x + tolerance, y + tolerance]],
      { layers: ['roads-base'] },
    );
    let best: { id: number; dist: number; rank: number } | null = null;
    const seen = new Set<number>();
    for (const f of feats) {
      const id = Number(f.id);
      if (seen.has(id)) continue;
      seen.add(id);
      // 用完整幾何（不是切過的 tile 幾何）算螢幕距離
      const full = this.data.roadFeatures.get(id);
      if (!full) continue;
      const d = this.screenDistance(full.geometry.coordinates, x, y);
      // 高架、快速道路常疊在平面道路正上方：差不多近時算平面道路
      const rank = d + (this.data.byId.get(id)?.x ? 4 : 0);
      if (!best || rank < best.rank) best = { id, dist: d, rank };
    }
    return best && best.dist <= tolerance ? { id: best.id, dist: best.dist } : null;
  }

  private screenDistance(lines: number[][][], x: number, y: number): number {
    let best = Infinity;
    const b = this.map.getBounds();
    const padLng = (b.getEast() - b.getWest()) * 0.2, padLat = (b.getNorth() - b.getSouth()) * 0.2;
    const W = b.getWest() - padLng, E = b.getEast() + padLng, S = b.getSouth() - padLat, N = b.getNorth() + padLat;
    for (const line of lines) {
      let prev: { x: number; y: number } | null = null;
      let prevIn = false;
      for (let i = 0; i < line.length; i++) {
        const c = line[i];
        const inView = c[0] >= W && c[0] <= E && c[1] >= S && c[1] <= N;
        if (!inView && !prevIn) { prev = null; prevIn = false; continue; }
        const p = this.map.project([c[0], c[1]]);
        // 補上前一個點，避免跨出畫面的線段被漏掉
        if (!prev && i > 0) prev = this.map.project([line[i - 1][0], line[i - 1][1]]);
        if (prev) {
          const dx = p.x - prev.x, dy = p.y - prev.y;
          const l2 = dx * dx + dy * dy;
          let t = l2 ? ((x - prev.x) * dx + (y - prev.y) * dy) / l2 : 0;
          t = Math.max(0, Math.min(1, t));
          best = Math.min(best, Math.hypot(x - (prev.x + t * dx), y - (prev.y + t * dy)));
        } else {
          best = Math.min(best, Math.hypot(x - p.x, y - p.y));
        }
        prev = p;
        prevIn = inView;
      }
    }
    return best;
  }

  /** 容器大小改變時（手機鍵盤彈出／收起）保持畫面上緣不動，避免地圖跳動 */
  private lastHeight = 0;
  resizeKeepTop() {
    const c = this.map.getContainer();
    const before = this.lastHeight || this.map.getCanvas().clientHeight;
    this.map.resize();
    const after = c.clientHeight;
    this.lastHeight = after;
    const dh = after - before;
    // resize() 保持中心不動；再往回平移半個高度差，畫面上緣就不會動
    if (dh && Math.abs(dh) < 2000) this.map.panBy([0, dh / 2], { duration: 0 });
  }

  get pool() { return this.poolIds; }

  destroy() {
    cancelAnimationFrame(this.flashTimer);
    this.map.remove();
  }
}
