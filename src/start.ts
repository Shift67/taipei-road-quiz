import { buildPool, CITIES, type GameData, type Tier } from './data';
import { MODE_LABEL, store, type Mode, type Session } from './store';
import { clear, fmtInt, fmtClock, h } from './ui';

export interface StartConfig {
  mode: Mode;
  districts: string[];
  timeLimitMin: number;
  count: number | 'all';
  tier: Tier;
}

interface Handlers {
  onStart: (cfg: StartConfig) => void;
  onResume: (s: Session) => void;
}

const MODE_DESC: Record<Mode, string> = {
  free: '地圖只有路網。把想得到的路名全部打出來，答對的路會亮起來。',
  guess: '地圖亮起一條路。打出它的名字。',
  locate: '給你一個路名。到地圖上點出那條路。',
};

export function districtSummary(names: string[], total: number): string {
  if (names.length === total) return '全部 41 區';
  if (names.length <= 3) return names.join('、');
  return `${names.slice(0, 2).join('、')} 等 ${names.length} 區`;
}

export function showStart(root: HTMLElement, data: GameData, handlers: Handlers, initialMode?: Mode) {
  const prefs = store.prefs();
  let mode: Mode | null = initialMode ?? null;
  const selected = new Set<string>((prefs.districts ?? []).filter((d) => data.districts.some((x) => x.name === d)));
  let timeLimitMin = prefs.timeLimitMin ?? 0;
  let count: number | 'all' = prefs.count ?? 20;

  const perDistrict = new Map<string, number>();
  for (const r of data.roads) for (const d of r.districts) perDistrict.set(d, (perDistrict.get(d) ?? 0) + 1);

  const render = () => {
    clear(root);
    root.append(mode ? districtStep() : modeStep());
    root.scrollTop = 0;
  };

  // ---- 第一步：選模式 -------------------------------------------------------
  const modeStep = () => {
    const saved = store.loadSession();
    let resume: HTMLElement | null = null;
    if (saved && saved.dataVersion !== data.version) {
      store.clearSession();
      resume = h('p', { class: 'note' }, '題庫資料更新了，上次的進度沒辦法接著玩。');
    } else if (saved) {
      const done = saved.free ? saved.free.answered.length : saved.quiz ? saved.quiz.results.length : 0;
      const total = saved.free
        ? buildPool(data, saved.districts).length
        : saved.quiz ? saved.quiz.queue.length : 0;
      resume = h('section', { class: 'resume' },
        h('div', { class: 'resume-text' },
          h('div', { class: 'resume-title' }, '上次還沒玩完'),
          h('div', { class: 'resume-meta' },
            `${MODE_LABEL[saved.mode]}・${districtSummary(saved.districts, data.districts.length)}・`,
            h('span', { class: 'mono' }, `${fmtInt(done)} / ${fmtInt(total)}`),
            saved.elapsedMs ? h('span', { class: 'mono' }, `・${fmtClock(saved.elapsedMs)}`) : null,
          ),
        ),
        h('div', { class: 'resume-actions' },
          h('button', { class: 'btn btn-primary', onclick: () => handlers.onResume(saved) }, '繼續'),
          h('button', { class: 'btn', onclick: () => { store.clearSession(); render(); } }, '不玩了'),
        ),
      );
    }
    return h('main', { class: 'start' },
      h('header', { class: 'start-head' },
        h('h1', { class: 'title' }, '台北路名大考驗'),
        h('p', { class: 'tagline' }, '認路靠記憶，不靠導航。'),
      ),
      resume,
      h('section', { class: 'step' },
        h('h2', { class: 'step-title' }, h('span', { class: 'mono step-no' }, '1'), '選模式'),
        h('div', { class: 'modes' },
          ...(['free', 'guess', 'locate'] as Mode[]).map((m, i) =>
            h('button', { class: 'mode-card', onclick: () => { mode = m; store.savePrefs({ mode: m }); render(); } },
              h('span', { class: 'mode-no mono' }, String(i + 1)),
              h('span', { class: 'mode-body' },
                h('span', { class: 'mode-name' }, MODE_LABEL[m]),
                h('span', { class: 'mode-desc' }, MODE_DESC[m]),
              ),
            ),
          ),
        ),
      ),
      footer(),
    );
  };

  // ---- 第二步：選區域＋設定 --------------------------------------------------
  const districtStep = () => {
    const m = mode!;
    const summary = h('div', { class: 'start-summary' });
    const startBtn = h('button', { class: 'btn btn-primary btn-start', onclick: () => go() }, '開始');
    const chips = new Map<string, HTMLButtonElement>();
    const cityToggles = new Map<string, HTMLButtonElement>();

    const update = () => {
      for (const [name, el] of chips) el.setAttribute('aria-pressed', String(selected.has(name)));
      for (const [city, el] of cityToggles) {
        const all = data.districts.filter((d) => d.city === city).every((d) => selected.has(d.name));
        el.textContent = all ? `取消${city}` : `全選${city}`;
      }
      const pool = buildPool(data, [...selected]);
      clear(summary);
      if (!selected.size) {
        summary.append('還沒選區');
      } else {
        const n = m === 'free' ? pool.length : new Set(pool.map((r) => r.key)).size;
        const q = count === 'all' ? n : Math.min(count, n);
        summary.append(
          `已選 `, h('span', { class: 'mono' }, String(selected.size)), ` 區・`,
          m === 'free'
            ? h('span', {}, h('span', { class: 'mono' }, fmtInt(n)), ' 條路')
            : h('span', {}, h('span', { class: 'mono' }, fmtInt(q)), ' 題（題庫 ', h('span', { class: 'mono' }, fmtInt(n)), '）'),
        );
      }
      startBtn.disabled = selected.size === 0;
    };

    const go = () => {
      if (!selected.size) return;
      const ds = data.districts.map((d) => d.name).filter((n) => selected.has(n));
      store.savePrefs({ districts: ds, timeLimitMin, count });
      handlers.onStart({ mode: m, districts: ds, timeLimitMin, count, tier: prefs.tier ?? 1 });
    };

    const cityBlock = (city: string) => {
      const ds = data.districts.filter((d) => d.city === city);
      const toggle = h('button', {
        class: 'link-btn',
        onclick: () => {
          const all = ds.every((d) => selected.has(d.name));
          ds.forEach((d) => (all ? selected.delete(d.name) : selected.add(d.name)));
          update();
        },
      });
      cityToggles.set(city, toggle);
      return h('div', { class: 'city' },
        h('div', { class: 'city-head' },
          h('h3', { class: 'city-name' }, city, h('span', { class: 'mono city-count' }, `${ds.length} 區`)),
          toggle,
        ),
        h('div', { class: 'chips' },
          ...ds.map((d) => {
            const el = h('button', {
              class: 'chip', 'aria-pressed': 'false',
              onclick: () => { selected.has(d.name) ? selected.delete(d.name) : selected.add(d.name); update(); },
            }, h('span', { class: 'chip-name' }, d.name), h('span', { class: 'chip-n mono' }, fmtInt(perDistrict.get(d.name) ?? 0)));
            chips.set(d.name, el);
            return el;
          }),
        ),
      );
    };

    const seg = <T extends string | number>(label: string, options: { v: T; t: string }[], get: () => T, set: (v: T) => void) => {
      const wrap = h('div', { class: 'seg', role: 'radiogroup', 'aria-label': label });
      const draw = () => {
        clear(wrap);
        for (const o of options) {
          wrap.append(h('button', {
            class: 'seg-btn', role: 'radio', 'aria-checked': String(get() === o.v),
            onclick: () => { set(o.v); draw(); update(); },
          }, o.t));
        }
      };
      draw();
      return h('div', { class: 'opt' }, h('div', { class: 'opt-label' }, label), wrap);
    };

    const flyToggle = () => {
      const cb = h('input', { type: 'checkbox', checked: store.prefs().autoFly ?? true }) as HTMLInputElement;
      cb.addEventListener('change', () => store.savePrefs({ autoFly: cb.checked }));
      return h('label', { class: 'toggle' }, cb, '答對後自動飛過去');
    };
    const options = m === 'free'
      ? seg<number>('計時', [{ v: 0, t: '不計時' }, { v: 10, t: '10 分' }, { v: 20, t: '20 分' }, { v: 30, t: '30 分' }],
        () => timeLimitMin, (v) => (timeLimitMin = v))
      : seg<number | 'all'>('題數', [{ v: 10, t: '10' }, { v: 20, t: '20' }, { v: 50, t: '50' }, { v: 'all', t: '全部' }],
        () => count, (v) => (count = v)) as HTMLElement;

    const el = h('main', { class: 'start start-districts' },
      h('div', { class: 'start-top' },
        h('button', { class: 'link-btn back', onclick: () => { mode = null; render(); } }, '換模式'),
        h('div', { class: 'start-mode' }, MODE_LABEL[m]),
      ),
      h('section', { class: 'step' },
        h('h2', { class: 'step-title' }, h('span', { class: 'mono step-no' }, '2'), '選區域'),
        h('div', { class: 'all-row' },
          h('button', { class: 'btn', onclick: () => { data.districts.forEach((d) => selected.add(d.name)); update(); } }, '全部 41 區'),
          h('button', { class: 'btn', onclick: () => { selected.clear(); update(); } }, '全部清除'),
        ),
        ...CITIES.map(cityBlock),
      ),
      h('section', { class: 'step' },
        h('h2', { class: 'step-title' }, h('span', { class: 'mono step-no' }, '3'), '設定'),
        options,
        m === 'free' ? flyToggle() : null,
      ),
      h('div', { class: 'start-bar' }, summary, startBtn),
    );
    update();
    return el;
  };

  // ---- 頁尾：紀錄與資料來源 --------------------------------------------------
  const footer = () => {
    const hist = store.history();
    const list = h('div', { class: 'history' });
    if (!hist.length) list.append(h('p', { class: 'note' }, '還沒有紀錄。'));
    else {
      list.append(h('table', { class: 'history-table' },
        h('tbody', {},
          ...hist.slice(0, 12).map((e) => h('tr', {},
            h('td', {}, new Date(e.at).toLocaleDateString('zh-TW', { month: 'numeric', day: 'numeric' })),
            h('td', {}, MODE_LABEL[e.mode]),
            h('td', { class: 'history-label' }, e.label),
            h('td', { class: 'mono num' }, `${fmtInt(e.correct)}/${fmtInt(e.total)}`),
            h('td', { class: 'mono num' }, e.total ? `${Math.round((e.correct / e.total) * 100)}%` : ''),
          )),
        ),
      ));
    }
    let armed = false;
    const clearBtn = h('button', {
      class: 'btn btn-quiet',
      onclick: () => {
        if (!armed) { armed = true; clearBtn.textContent = '再按一次確定清除'; return; }
        store.clearAll();
        render();
      },
    }, '清除紀錄');
    return h('footer', { class: 'start-foot' },
      h('details', { class: 'records' },
        h('summary', {}, '紀錄與設定'),
        list,
        h('div', { class: 'records-actions' }, clearBtn,
          h('span', { class: 'note' }, '會清掉進行中的進度、歷史紀錄和上次的選區。')),
      ),
      h('p', { class: 'source' }, `題庫 ${fmtInt(data.roads.length)} 條路・資料：${data.source}・版本 ${data.version}`),
    );
  };

  render();
}
