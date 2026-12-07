// 台灣路名牌：綠底白字、內框白線，左邊路名、右邊段號，下面一行英文。
// 這是整個網站唯一的招牌元素，只在「答對」時出現。
import { splitSegment, numToZh } from './names';

const ABBR: [RegExp, string][] = [
  [/\bRoad\b/gi, 'Rd.'],
  [/\bStreet\b/gi, 'St.'],
  [/\bAvenue\b/gi, 'Ave.'],
  [/\bBoulevard\b/gi, 'Blvd.'],
  [/\bNorth\b/gi, 'N.'],
  [/\bSouth\b/gi, 'S.'],
  [/\bEast\b/gi, 'E.'],
  [/\bWest\b/gi, 'W.'],
  [/\bRd\b(?!\.)/g, 'Rd.'],
  [/\bSt\b(?!\.)/g, 'St.'],
];

/** OSM 的 name:en 常見寫法不一，整理成路牌上的樣子，段號另外放 */
export function signEnglish(en: string | undefined): string {
  if (!en) return '';
  let s = en
    .replace(/,?\s*\b(Sec(tion)?\.?)\s*\d+\s*,?/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^,|,$/g, '')
    .trim();
  for (const [re, rep] of ABBR) s = s.replace(re, rep);
  return s;
}

export function buildSign(name: string, en?: string): HTMLElement {
  const { base, seg } = splitSegment(name);
  const el = document.createElement('div');
  el.className = 'sign';
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', name);
  const inner = document.createElement('div');
  inner.className = 'sign-inner';
  const main = document.createElement('div');
  main.className = 'sign-main';
  const zh = document.createElement('div');
  zh.className = 'sign-zh';
  zh.textContent = base;
  main.append(zh);
  const enText = signEnglish(en);
  if (enText) {
    const e = document.createElement('div');
    e.className = 'sign-en';
    e.textContent = enText;
    main.append(e);
  }
  inner.append(main);
  if (seg !== null) {
    const s = document.createElement('div');
    s.className = 'sign-seg';
    const sz = document.createElement('div');
    sz.className = 'sign-seg-zh';
    sz.textContent = numToZh(seg) + '段';
    s.append(sz);
    if (enText) {
      const se = document.createElement('div');
      se.className = 'sign-en';
      se.textContent = 'Sec. ' + seg;
      s.append(se);
    }
    inner.append(s);
  }
  el.append(inner);
  return el;
}
