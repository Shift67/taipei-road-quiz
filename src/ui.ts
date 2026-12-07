// 極簡 DOM 小工具
type Attrs = Record<string, string | number | boolean | null | undefined | EventListener>;
type Child = Node | string | number | null | undefined | false;

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'class') el.className = String(v);
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
  append(el, children);
  return el;
}

export function append(el: HTMLElement, children: Child[]) {
  for (const c of children) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
}

export function clear(el: HTMLElement) {
  while (el.firstChild) el.firstChild.remove();
}

export const fmtInt = (n: number) => n.toLocaleString('en-US');
export const fmtPct = (a: number, b: number) => (b ? ((a / b) * 100).toFixed(1) : '0.0') + '%';

export function fmtClock(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

export const isCoarse = () => window.matchMedia('(pointer: coarse)').matches;
export const isWide = () => window.matchMedia('(min-width: 900px)').matches;

export function shuffle<T>(arr: T[]): T[] {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** 按鈕按下時不要搶走輸入框的 focus（手機鍵盤才不會收起來又彈出） */
export function keepFocus(el: HTMLElement) {
  el.addEventListener('mousedown', (e) => e.preventDefault());
}
