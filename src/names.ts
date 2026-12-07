// 路名正規化：build-data 和前端共用同一套規則，確保「題庫裡的名字」和「玩家打的字」走同一條路。
// 規則：全半形一律轉半形、去掉所有空白、臺→台、段號（國字／阿拉伯數字／全形數字）統一成國字。
// 不做模糊比對、不容錯字。

const ZH_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];

/** 1–99 轉國字：1→一、10→十、12→十二、20→二十 */
export function numToZh(n: number): string {
  if (!Number.isInteger(n) || n <= 0 || n >= 100) return String(n);
  if (n < 10) return ZH_DIGITS[n];
  const tens = Math.floor(n / 10);
  const ones = n % 10;
  return (tens === 1 ? '' : ZH_DIGITS[tens]) + '十' + (ones ? ZH_DIGITS[ones] : '');
}

/** 國字轉數字（一～九十九），不合法回傳 null */
export function zhToNum(s: string): number | null {
  if (!s) return null;
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  const idx = (c: string) => ZH_DIGITS.indexOf(c);
  if (s.length === 1) {
    if (s === '十') return 10;
    const v = idx(s);
    return v > 0 ? v : null;
  }
  const m = s.match(/^([一二三四五六七八九])?十([一二三四五六七八九])?$/);
  if (m) {
    const tens = m[1] ? idx(m[1]) : 1;
    const ones = m[2] ? idx(m[2]) : 0;
    return tens * 10 + ones;
  }
  return null;
}

/** 全形轉半形、去空白（含全形空白），但保留臺／台原字 */
export function cleanText(s: string): string {
  return s.normalize('NFKC').replace(/[\s　​]+/g, '');
}

/** 段號統一成國字：「3段」「３段」「三段」都變「三段」 */
export function unifySegment(s: string): string {
  return s.replace(/(\d+)段/g, (_, d: string) => numToZh(parseInt(d, 10)) + '段');
}

/** 顯示用名稱：清掉空白與全形，段號轉國字，保留原本的臺／台 */
export function displayName(raw: string): string {
  return unifySegment(cleanText(raw));
}

/** 比對用 key：顯示名稱再把臺→台 */
export function nameKey(raw: string): string {
  return displayName(raw).replace(/臺/g, '台');
}

const SEG_RE = /^(.+?)([一二三四五六七八九十]+)段$/;

/** 拆出基底路名與段號。沒有段就 seg = null */
export function splitSegment(name: string): { base: string; seg: number | null } {
  const m = name.match(SEG_RE);
  if (m) {
    const n = zhToNum(m[2]);
    if (n !== null) return { base: m[1], seg: n };
  }
  return { base: name, seg: null };
}
