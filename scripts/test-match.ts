/**
 * 名稱比對測試：npm test
 * 用真的題庫（public/data/roads-index.json）跑一遍。
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Matcher } from '../src/match';
import { nameKey, numToZh, zhToNum, displayName } from '../src/names';
import type { RoadEntry } from '../src/data';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const index = JSON.parse(readFileSync(path.join(ROOT, 'public/data/roads-index.json'), 'utf8'));
const roads: RoadEntry[] = index.roads.map((r: any) => ({ ...r, key: nameKey(r.name), baseKey: nameKey(r.base) }));
const aliases = new Map<string, string>(Object.entries(index.aliases as Record<string, string>).map(([a, c]) => [nameKey(a), nameKey(c)]));
const allKeys = new Set(roads.map((r) => r.key));

let pass = 0, fail = 0;
function check(label: string, cond: boolean, detail = '') {
  if (cond) { pass++; console.log(`  ok   ${label}`); }
  else { fail++; console.log(`  FAIL ${label} ${detail}`); }
}

console.log('數字轉換');
check('numToZh 1/10/12/20/21', [1, 10, 12, 20, 21].map(numToZh).join(',') === '一,十,十二,二十,二十一');
check('zhToNum 三/十/十二/二十一', ['三', '十', '十二', '二十一'].map(zhToNum).join(',') === '3,10,12,21');

console.log('正規化');
check('臺北 = 台北', nameKey('臺北') === nameKey('台北'));
check('3段 = 三段 = ３段', new Set(['忠孝東路3段', '忠孝東路三段', '忠孝東路３段']).size === 3 &&
  new Set(['忠孝東路3段', '忠孝東路三段', '忠孝東路３段'].map(nameKey)).size === 1);
check('前後空白、中間空白、全形空白', nameKey('  忠孝東路　三段 ') === nameKey('忠孝東路三段'));
check('全形英數轉半形', nameKey('ＡＢＣ１２') === 'ABC12');
check('displayName 保留臺', displayName('臺北 大道3段') === '臺北大道三段');

// 用台北市全部 12 區當題庫
const taipei = index.districts.filter((d: any) => d.city === '台北市').map((d: any) => d.name);
const pool = roads.filter((r) => r.districts.some((d) => taipei.includes(d)));
const m = new Matcher(pool, aliases, allKeys);
console.log(`題庫：台北市 12 區，${pool.length} 題`);

console.log('段號三種寫法');
for (const q of ['忠孝東路三段', '忠孝東路3段', '忠孝東路３段', ' 忠孝東路 三段 ']) {
  const r = m.lookup(q);
  check(`「${q}」→ 忠孝東路三段`, r.kind === 'match' && r.roads[0].name === '忠孝東路三段', JSON.stringify(r.kind));
}

console.log('臺／台');
const taiRoad = roads.find((r) => /[台臺]/.test(r.name));
if (taiRoad) {
  const pm = new Matcher(roads, aliases, allKeys);
  const a = taiRoad.name.replace(/臺/g, '台'), b = taiRoad.name.replace(/台/g, '臺');
  const r1 = pm.lookup(a), r2 = pm.lookup(b);
  check(`「${a}」與「${b}」都答對`, r1.kind === 'match' && r2.kind === 'match' && r1.key === r2.key);
} else {
  check('題庫裡有含「台／臺」的路名可測', false, '找不到');
}
check('「台北」「臺北」key 相同', nameKey('臺北市') === nameKey('台北市'));

console.log('只打基底路名');
const zs = m.lookup('中山北路');
check('「中山北路」→ 提示分段', zs.kind === 'base', zs.kind);
if (zs.kind === 'base') {
  console.log(`       中山北路共 ${zs.segs.length} 段：${zs.segs.map((s) => numToZh(s.seg) + '段').join('、')}`);
  check('中山北路有 7 段', zs.segs.length === 7, String(zs.segs.length));
}
const bad = m.lookup('中山北路十段');
check('「中山北路十段」→ 提示（沒有這段）', bad.kind === 'base' && bad.askedSeg === 10, bad.kind);

console.log('不做模糊比對');
check('錯字「忠效東路三段」不算', m.lookup('忠效東路三段').kind === 'none');
check('少字「忠孝東三段」不算', m.lookup('忠孝東三段').kind !== 'match');
check('「忠孝東路三」不算', m.lookup('忠孝東路三').kind !== 'match');

console.log('範圍外');
const ntpOnly = roads.find((r) => !r.districts.some((d) => taipei.includes(d)) && !pool.some((p) => p.key === r.key));
if (ntpOnly) check(`新北的「${ntpOnly.name}」在台北市題庫 → outside`, m.lookup(ntpOnly.name).kind === 'outside');

console.log(`\n${pass} 通過，${fail} 失敗`);
process.exit(fail ? 1 : 0);
