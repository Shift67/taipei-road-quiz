// 分享成績：畫一張圖片卡（模式、難度、區域、分數、日期、版本號），可以下載或用系統分享
import { h } from './ui';
import { VERSION } from './version';

export interface ShareInfo {
  mode: string;
  tier: string;
  area: string;
  /** 大字：例如「17 / 20」 */
  score: string;
  /** 小字：例如「正確率 85%・用時 04:12」 */
  sub: string;
  /** 例如「今日 10 題」 */
  badge?: string;
  date: Date;
}

const W = 1080, H = 1350;
const C = { bg: '#f1f2f0', ink: '#1f2422', ink2: '#5b615e', ink3: '#8b908d', line: '#d4d7d3', sign: '#0a6a3f' };
const HEAD = "'Noto Sans TC', 'PingFang TC', 'Microsoft JhengHei', sans-serif";
const MONO = "'JetBrains Mono', ui-monospace, Menlo, monospace";

async function draw(info: ShareInfo): Promise<HTMLCanvasElement> {
  // 字型要先載好，canvas 才畫得出 Noto Sans TC
  try {
    await Promise.all([
      document.fonts.load(`900 80px 'Noto Sans TC'`, '台北路名大考驗'),
      document.fonts.load(`700 40px 'Noto Sans TC'`, info.mode + info.area),
      document.fonts.load(`500 40px 'JetBrains Mono'`, '0123456789/'),
    ]);
  } catch { /* 用系統字也行 */ }
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const g = cv.getContext('2d')!;
  g.fillStyle = C.bg; g.fillRect(0, 0, W, H);
  const x0 = 90;
  // 標題
  g.fillStyle = C.ink; g.textBaseline = 'alphabetic';
  g.font = `900 96px ${HEAD}`;
  g.fillText('台北路名大考驗', x0, 210);
  g.fillRect(x0, 260, W - x0 * 2, 6);
  // 模式・難度・區域
  g.font = `700 52px ${HEAD}`;
  g.fillText(info.mode, x0, 370);
  const mw = g.measureText(info.mode).width;
  g.font = `700 40px ${HEAD}`;
  g.fillStyle = C.ink2;
  g.fillText(`${info.tier}`, x0 + mw + 28, 370);
  g.font = `400 38px ${HEAD}`;
  wrap(g, info.area, x0, 440, W - x0 * 2, 50, 2);
  // 路名牌樣式的分數
  const sy = 560, sh = 380;
  g.fillStyle = C.sign; roundRect(g, x0, sy, W - x0 * 2, sh, 22); g.fill();
  g.strokeStyle = '#ffffff'; g.lineWidth = 8; roundRect(g, x0 + 18, sy + 18, W - x0 * 2 - 36, sh - 36, 14); g.stroke();
  g.fillStyle = '#ffffff'; g.textAlign = 'center';
  g.font = `500 150px ${MONO}`;
  g.fillText(info.score, W / 2, sy + 210);
  g.font = `700 40px ${HEAD}`;
  g.fillText(info.sub, W / 2, sy + 300);
  g.textAlign = 'left';
  if (info.badge) {
    g.fillStyle = C.ink; g.font = `700 44px ${HEAD}`;
    g.fillText(info.badge, x0, sy + sh + 90);
  }
  // 頁尾：日期、版本
  g.fillStyle = C.line; g.fillRect(x0, H - 170, W - x0 * 2, 2);
  g.fillStyle = C.ink3; g.font = `500 34px ${MONO}`;
  const d = info.date;
  g.fillText(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`, x0, H - 100);
  g.textAlign = 'right';
  g.fillText(VERSION, W - x0, H - 100);
  g.textAlign = 'left';
  g.font = `400 30px ${HEAD}`;
  g.fillText('認路靠記憶，不靠導航。', x0, H - 50);
  return cv;
}

function roundRect(g: CanvasRenderingContext2D, x: number, y: number, w: number, hh: number, r: number) {
  g.beginPath();
  g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + hh, r); g.arcTo(x + w, y + hh, x, y + hh, r);
  g.arcTo(x, y + hh, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
}

function wrap(g: CanvasRenderingContext2D, text: string, x: number, y: number, maxW: number, lh: number, maxLines: number) {
  let line = '', n = 0;
  for (const ch of text) {
    if (g.measureText(line + ch).width > maxW) {
      if (++n >= maxLines) { g.fillText(line.slice(0, -1) + '…', x, y); return; }
      g.fillText(line, x, y); y += lh; line = ch;
    } else line += ch;
  }
  g.fillText(line, x, y);
}

/** 打開分享視窗：預覽圖片、下載、系統分享 */
export async function openShare(info: ShareInfo) {
  const cv = await draw(info);
  const blob: Blob = await new Promise((r) => cv.toBlob((b) => r(b!), 'image/png'));
  const url = URL.createObjectURL(blob);
  const fname = `台北路名大考驗-${info.date.toISOString().slice(0, 10)}.png`;
  const file = new File([blob], fname, { type: 'image/png' });
  const canShare = typeof navigator.canShare === 'function' && navigator.canShare({ files: [file] });
  const dlg = h('dialog', { class: 'share-dlg' }) as HTMLDialogElement;
  const close = () => { dlg.close(); dlg.remove(); URL.revokeObjectURL(url); };
  dlg.append(
    h('div', { class: 'share-head' }, h('h2', {}, '分享成績'), h('button', { class: 'btn btn-quiet', type: 'button', onclick: close }, '關閉')),
    h('img', { class: 'share-img', src: url, alt: `成績卡：${info.mode} ${info.score}` }),
    h('div', { class: 'share-actions' },
      canShare ? h('button', {
        class: 'btn btn-primary', type: 'button',
        onclick: async () => { try { await navigator.share({ files: [file], title: '台北路名大考驗' }); } catch { /* 取消分享 */ } },
      }, '分享') : null,
      h('a', { class: 'btn' + (canShare ? '' : ' btn-primary'), href: url, download: fname }, '下載圖片'),
    ),
  );
  dlg.addEventListener('click', (e) => { if (e.target === dlg) close(); });
  dlg.addEventListener('cancel', () => setTimeout(close, 0));
  document.body.append(dlg);
  dlg.showModal();
}
