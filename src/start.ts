import { areaToken, buildCrossingPool, buildPool, CITIES, isAreaToken, isKnownUnit, loadCrossings, TIER_LABEL, unitLabel, type Crossing, type GameData, type Tier } from './data';
import { DAILY_COUNT, dailySpec, today } from './daily';
import { districtMiniMap } from './minimap';
import { MODE_LABEL, store, type Mode, type Session } from './store';
import { clear, fmtInt, fmtClock, h } from './ui';
import { CHANGELOG, VERSION } from './version';

export interface StartConfig {
  mode: Mode;
  districts: string[];
  timeLimitMin: number;
  count: number | 'all';
  tier: Tier;
  /** 每日挑戰的日期 */
  daily?: string;
}

interface Handlers {
  onStart: (cfg: StartConfig) => void;
  onResume: (s: Session) => void;
}

/** 首頁的模式順序：自由輸入最推薦 */
const MODES: Mode[] = ['free', 'guess', 'locate', 'cross'];
const MODE_DESC: Record<Mode, string> = {
  locate: '給你路名，在地圖上點出來。',
  guess: '地圖亮起一條路，打出名字。',
  cross: '給你兩條路，點出它們的路口。',
  free: '想得到的路名全部打出來。',
};

export function districtSummary(names: string[], total: number): string {
  const ds = names.filter((n) => !isAreaToken(n));
  const areas = names.filter(isAreaToken).map(unitLabel);
  if (!areas.length) {
    if (ds.length === total) return '全部 41 區';
    if (ds.length <= 3) return ds.join('、');
    return `${ds.slice(0, 2).join('、')} 等 ${ds.length} 區`;
  }
  const all = [...(ds.length === total ? ['全部 41 區'] : ds), ...areas];
  if (all.length <= 3) return all.join('、');
  return `${all.slice(0, 2).join('、')} 等 ${all.length} 處`;
}

export function showStart(root: HTMLElement, data: GameData, handlers: Handlers) {
  const prefs = store.prefs();
  const validModes = new Set<Mode>(MODES);
  let mode: Mode = prefs.mode && validModes.has(prefs.mode) ? prefs.mode : 'free';
  const selected = new Set<string>((prefs.districts ?? []).filter((d) => isKnownUnit(data, d)));
  /** 選取範圍：區（依清單順序），再來是生活圈 */
  const ordered = () => [...data.districts.map((d) => d.name), ...data.areas.map((a) => areaToken(a.id))].filter((n) => selected.has(n));
  if (!prefs.districts) data.districts.filter((d) => d.city === '台北市').forEach((d) => selected.add(d.name));
  let timeLimitMin = prefs.timeLimitMin ?? 0;
  let count: number | 'all' = prefs.count ?? 20;
  let tier: Tier = prefs.tier ?? 1;
  let crossings: Crossing[] | null = null;
  let mrt = prefs.mrt ?? false;

  const save = () => store.savePrefs({
    mode, tier, count, timeLimitMin, mrt, districts: ordered(),
  });

  clear(root);
  const main = h('main', { class: 'start' });
  root.append(main);

  // ---- 繼續上一局 ------------------------------------------------------------
  const resumeBlock = () => {
    const saved = store.loadSession();
    if (saved && saved.dataVersion !== data.version) {
      store.clearSession();
      return h('p', { class: 'note resume-note' }, '題庫資料更新了，上次的進度沒辦法接著玩。');
    }
    if (!saved) return null;
    const done = saved.free ? saved.free.answered.length : saved.quiz ? saved.quiz.results.length : 0;
    const total = saved.free ? buildPool(data, saved.districts, saved.tier ?? 3).length : saved.quiz ? saved.quiz.queue.length : 0;
    return h('section', { class: 'resume' },
      h('div', { class: 'resume-text' },
        h('div', { class: 'resume-title' }, saved.daily ? '今日挑戰還沒做完' : '繼續上一局'),
        h('div', { class: 'resume-meta' },
          `${MODE_LABEL[saved.mode]}・${TIER_LABEL[saved.tier ?? 3]}・${districtSummary(saved.districts, data.districts.length)}・`,
          h('span', { class: 'mono' }, `${fmtInt(done)} / ${fmtInt(total)}`),
          saved.elapsedMs ? h('span', { class: 'mono' }, `・${fmtClock(saved.elapsedMs)}`) : null,
        ),
      ),
      h('div', { class: 'resume-actions' },
        h('button', { class: 'btn btn-primary', onclick: () => handlers.onResume(saved) }, '繼續'),
        h('button', { class: 'btn', onclick: () => { store.clearSession(); render(); } }, '不玩了'),
      ),
    );
  };

  // ---- 今日 10 題 -----------------------------------------------------
  const extraCards = () => {
    const date = today();
    const spec = dailySpec(data, date);
    const rec = store.daily(date);
    const daily = h('button', {
      class: 'mini-card', type: 'button', disabled: !!rec,
      onclick: () => handlers.onStart({
        mode: spec.mode, districts: spec.districts, tier: spec.tier, count: DAILY_COUNT, timeLimitMin: 0, daily: date,
      }),
    },
    h('span', { class: 'mini-card-title' }, `今日 ${DAILY_COUNT} 題`),
    h('span', { class: 'mini-card-meta' }, rec
      ? h('span', {}, '今天做過了：', h('span', { class: 'mono' }, `${rec.score}/${rec.total}`))
      : `${MODE_LABEL[spec.mode]}・台北市・每人題目一樣`));
    return h('div', { class: 'mini-cards' }, daily);
  };

  // ---- 1. 模式 --------------------------------------------------------------
  const modeCards = h('div', { class: 'mode-grid', role: 'radiogroup', 'aria-label': '模式' });
  const timerSeg = h('div', { class: 'seg seg-small', role: 'radiogroup', 'aria-label': '計時' });
  const drawTimer = () => {
    clear(timerSeg);
    for (const [v, t] of [[0, '不計時'], [10, '10 分'], [20, '20 分'], [30, '30 分']] as const) {
      timerSeg.append(h('button', {
        class: 'seg-btn', type: 'button', role: 'radio', 'aria-checked': String(timeLimitMin === v),
        onclick: (e: Event) => { e.stopPropagation(); timeLimitMin = v; save(); drawTimer(); },
      }, t));
    }
  };
  const pickMode = (m: Mode) => { mode = m; save(); drawModes(); update(); };
  const drawModes = () => {
    clear(modeCards);
    MODES.forEach((m) => {
      const on = m === mode;
      modeCards.append(h('div', {
        class: 'mode-tile', role: 'radio', tabindex: 0, 'aria-checked': String(on),
        onclick: () => pickMode(m),
        onkeydown: (e: Event) => {
          const k = (e as KeyboardEvent).key;
          if ((k === 'Enter' || k === ' ') && e.target === e.currentTarget) { e.preventDefault(); pickMode(m); }
        },
      },
      h('span', { class: 'mode-tile-name' }, MODE_LABEL[m], m === 'free' ? h('span', { class: 'mode-tag' }, '推薦') : null),
      h('span', { class: 'mode-tile-desc' }, MODE_DESC[m]),
      // 計時只在自由輸入
      m === 'free' && on ? timerSeg : null));
    });
    drawTimer();
    countRow.hidden = mode === 'free';
    if (mode === 'cross' && !crossings) {
      loadCrossings().then((c) => { crossings = c; update(); }).catch(() => { /* 開始時再試 */ });
    }
  };

  // ---- 2. 區域：勾選清單（依縣市分組），旁邊是預覽縮圖 ----------------------------
  let mastery = store.mastery(tier);
  const mini = districtMiniMap(data, {
    isSelected: (n) => selected.has(n),
    shapes: data.areas.map((a) => ({ id: areaToken(a.id), name: a.name, rings: a.rings })),
    isShapeSelected: (id) => selected.has(id),
  });
  const checks = new Map<string, { input: HTMLInputElement; pct: HTMLElement }>();
  const groupHead = (title: string | Node, names: string[]) => h('div', { class: 'check-head' },
    h('span', { class: 'check-title' }, title),
    h('span', { class: 'check-btns' },
      h('button', { class: 'btn btn-small', type: 'button', onclick: () => { names.forEach((n) => selected.add(n)); save(); update(); } }, '全選'),
      h('button', { class: 'btn btn-small', type: 'button', onclick: () => { names.forEach((n) => selected.delete(n)); save(); update(); } }, '清除')));
  const checkItem = (key: string, label: string, onChange: (on: boolean) => void) => {
    const input = h('input', { type: 'checkbox' }) as HTMLInputElement;
    input.addEventListener('change', () => onChange(input.checked));
    const pct = h('span', { class: 'check-pct mono' });
    checks.set(key, { input, pct });
    return h('label', { class: 'check' }, input, h('span', { class: 'check-name' }, label), pct);
  };
  const districtGroups = CITIES.map((city) => {
    const ds = data.districts.filter((x) => x.city === city);
    return h('fieldset', { class: 'check-group' },
      h('legend', { class: 'sr-only' }, city),
      groupHead(`${city}（${ds.length} 區）`, ds.map((d) => d.name)),
      h('div', { class: 'check-grid' }, ...ds.map((d) => checkItem(d.name, d.name, (on) => {
        on ? selected.add(d.name) : selected.delete(d.name); save(); update();
      }))));
  });
  // 生活圈（測試）：手畫的範圍，可以和區混選，範圍取聯集
  const areaGroup = data.areas.length ? h('fieldset', { class: 'check-group check-group-areas' },
    h('legend', { class: 'sr-only' }, '生活圈（測試）'),
    groupHead(h('span', {}, '生活圈（測試）', h('span', { class: 'mode-tag test-tag' }, '測試')), data.areas.map((a) => areaToken(a.id))),
    h('div', { class: 'check-grid check-grid-areas' }, ...data.areas.map((a) => {
      const tok = areaToken(a.id);
      const item = checkItem(tok, a.name, (on) => { on ? selected.add(tok) : selected.delete(tok); save(); update(); });
      item.classList.add('check-area');
      item.querySelector('.check-name')!.append(h('span', { class: 'check-desc' }, a.desc));
      item.title = a.desc;
      return item;
    }))) : null;
  const areaTotal = h('div', { class: 'area-total' });
  const masteryNote = h('div', { class: 'opt-note area-note' });

  // ---- 3. 難度、4. 題數 -----------------------------------------------------
  const tierSeg = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': '難度' });
  const drawTier = () => {
    clear(tierSeg);
    for (const t of [1, 2, 3] as Tier[]) {
      tierSeg.append(h('button', {
        class: 'seg-btn', type: 'button', role: 'radio', 'aria-checked': String(tier === t),
        onclick: () => { tier = t; save(); drawTier(); mastery = store.mastery(tier); update(); },
      }, TIER_LABEL[t]));
    }
  };
  const tierNote = h('div', { class: 'opt-note' });
  const countSeg = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': '題數' });
  const drawCount = () => {
    clear(countSeg);
    for (const [v, t] of [[10, '10'], [20, '20'], [50, '50'], ['all', '全部']] as const) {
      countSeg.append(h('button', {
        class: 'seg-btn', type: 'button', role: 'radio', 'aria-checked': String(count === v),
        onclick: () => { count = v; save(); drawCount(); update(); },
      }, t));
    }
  };
  const countRow = h('div', { class: 'opt' }, h('div', { class: 'opt-label' }, '題數'), countSeg);
  // 捷運路網圖：輔助用，不扣分、不影響成績；遊戲中右上角也能切換
  const mrtInput = h('input', { type: 'checkbox', checked: mrt }) as HTMLInputElement;
  mrtInput.addEventListener('change', () => { mrt = mrtInput.checked; save(); });
  const mrtRow = h('label', { class: 'toggle mrt-toggle' }, mrtInput,
    h('span', {}, '顯示捷運路網圖', h('span', { class: 'opt-note-inline' }, '捷運線、車站和站名。只是輔助，不影響成績；遊戲中右上角也能切換')));

  // ---- 開始 -----------------------------------------------------------------
  const total = h('div', { class: 'start-total' });
  const startBtn = h('button', { class: 'btn btn-primary btn-start', type: 'button', onclick: () => go() }, '開始');
  const go = () => {
    if (!selected.size) return;
    save();
    handlers.onStart({ mode, districts: ordered(), timeLimitMin, count, tier });
  };

  const update = () => {
    mini.update();
    for (const [n, c] of checks) {
      c.input.checked = selected.has(n);
      const m = mastery[n];
      c.pct.textContent = m === undefined ? '' : `${Math.round(m * 100)}%`;
    }
    masteryNote.hidden = !Object.keys(mastery).length;
    masteryNote.textContent = `區名旁的百分比：自由輸入（${TIER_LABEL[tier]}）答出的比例`;
    const ds = [...selected];
    const pool = buildPool(data, ds, tier);
    clear(total);
    let n = 0;
    let ready = true;
    if (!selected.size) total.append('先選區域');
    else if (mode === 'free') { n = pool.length; total.append('共 ', h('span', { class: 'mono' }, fmtInt(n)), ' 條路'); }
    else if (mode === 'cross') {
      if (!crossings) { total.append('計算題數…'); ready = false; }
      else {
        const all = buildCrossingPool(data, crossings, ds, tier).length;
        n = count === 'all' ? all : Math.min(count, all);
        total.append('共 ', h('span', { class: 'mono' }, fmtInt(n)), ' 題');
      }
    } else {
      const all = new Set(pool.map((r) => r.key)).size;
      n = count === 'all' ? all : Math.min(count, all);
      total.append('共 ', h('span', { class: 'mono' }, fmtInt(n)), ' 題');
    }
    areaTotal.replaceChildren(...[...total.childNodes].map((n) => n.cloneNode(true)));
    tierNote.textContent = tier === 1 ? '主幹道和有名的老街' : tier === 2 ? '再加上次要道路和比較長的街' : '全部的路，包括小街';
    startBtn.disabled = !selected.size || !ready || n === 0;
  };

  // ---- 頁尾：紀錄、版本 -------------------------------------------------------
  const footer = () => {
    const hist = store.history();
    const list = h('div', { class: 'history' });
    if (!hist.length) list.append(h('p', { class: 'note' }, '還沒有紀錄。'));
    else {
      list.append(h('table', { class: 'history-table' },
        h('tbody', {},
          ...hist.slice(0, 12).map((e) => h('tr', {},
            h('td', {}, new Date(e.at).toLocaleDateString('zh-TW', { month: 'numeric', day: 'numeric' })),
            h('td', {}, MODE_LABEL[e.mode] ?? ''),
            h('td', { class: 'history-label' }, (e.tier ? TIER_LABEL[e.tier] + '・' : '') + e.label),
            h('td', { class: 'mono num' }, `${fmtInt(e.correct)}/${fmtInt(e.total)}`),
            h('td', { class: 'mono num' }, e.total ? `${Math.round((e.correct / e.total) * 100)}%` : ''),
          )),
        ),
      ));
    }
    let armed = false;
    const clearBtn = h('button', {
      class: 'btn btn-quiet', type: 'button',
      onclick: () => {
        if (!armed) { armed = true; clearBtn.textContent = '再按一次確定清除'; return; }
        store.clearAll();
        showStart(root, data, handlers);
      },
    }, '清除紀錄');
    const autoFly = h('input', { type: 'checkbox', checked: store.prefs().autoFly ?? true }) as HTMLInputElement;
    autoFly.addEventListener('change', () => store.savePrefs({ autoFly: autoFly.checked }));

    const dialog = h('dialog', { class: 'changelog' },
      h('div', { class: 'changelog-head' }, h('h2', {}, '更新紀錄'),
        h('button', { class: 'btn btn-quiet', type: 'button', onclick: () => dialog.close() }, '關閉')),
      ...CHANGELOG.map((c) => h('section', { class: 'changelog-item' },
        h('h3', { class: 'mono' }, c.v),
        h('ul', {}, ...c.items.map((t) => h('li', {}, t))),
      )),
    ) as HTMLDialogElement;
    dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });

    return h('footer', { class: 'start-foot' },
      h('details', { class: 'records' },
        h('summary', {}, '紀錄與設定'),
        list,
        h('label', { class: 'toggle' }, autoFly, '自由輸入答對後自動飛過去'),
        h('div', { class: 'records-actions' }, clearBtn,
          h('span', { class: 'note' }, '會清掉進行中的進度、歷史紀錄和上次的設定。')),
      ),
      h('p', { class: 'source' }, `資料：${data.source}・題庫 ${data.version}`),
      h('button', { class: 'version mono', type: 'button', 'aria-label': `版本 ${VERSION}，看更新紀錄`, onclick: () => dialog.showModal() }, VERSION),
      h('div', { class: 'byline' }, 'by 大鼻子哥布林'),
      dialog,
    );
  };

  const render = () => {
    clear(main);
    const resume = resumeBlock();
    main.append(
      h('header', { class: 'start-head' },
        h('h1', { class: 'title' }, '台北路名大考驗'),
        h('p', { class: 'tagline' }, '認路靠記憶，不靠導航。'),
      ),
      ...(resume ? [resume] : []),
      extraCards(),
      h('section', { class: 'step' }, h('h2', { class: 'step-title' }, '模式'), modeCards),
      h('section', { class: 'step' },
        h('h2', { class: 'step-title' }, '區域'),
        h('div', { class: 'area-grid' },
          h('div', { class: 'area-map' }, mini.el),
          h('div', { class: 'area-list' }, ...districtGroups, areaGroup, masteryNote, areaTotal)),
      ),
      h('section', { class: 'step step-opts' },
        h('div', { class: 'opt' }, h('div', { class: 'opt-label' }, '難度'), tierSeg),
        tierNote,
        countRow,
        mrtRow,
      ),
      h('div', { class: 'start-bar' }, total, startBtn),
      footer(),
    );
    drawModes();
    drawTier();
    drawCount();
    update();
  };
  render();
}
