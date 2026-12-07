import { buildCrossingPool, buildPool, districtBounds, loadCrossings, placeLabel, segRange, type GameData, type RoadEntry } from './data';
import { seeded } from './daily';
import { QuizMap } from './map';
import { Matcher } from './match';
import { buildSign } from './sign';
import { MODE_LABEL, store, type Mode, type QResult, type Session } from './store';
import { districtSummary, mistakeRoads, type StartConfig } from './start';
import { clear, fmtClock, fmtInt, fmtPct, h, isCoarse, isWide, keepFocus } from './ui';
import { onViewportChange } from './viewport';

export interface GameHandlers {
  /** 回開始畫面 */
  onExit: () => void;
  /** 同樣設定再玩一次 */
  onRestart: (cfg: StartConfig) => void;
}

export async function newSession(data: GameData, cfg: StartConfig): Promise<Session> {
  const s: Session = {
    dataVersion: data.version,
    mode: cfg.mode,
    districts: cfg.districts,
    tier: cfg.tier,
    ...(cfg.daily ? { daily: cfg.daily } : {}),
    ...(cfg.practice ? { practice: true } : {}),
    startedAt: Date.now(),
    elapsedMs: 0,
  };
  // 每日挑戰：用日期當亂數種子，每個人同一天的題目都一樣
  const rnd = cfg.daily ? seeded('trq-daily-' + cfg.daily) : Math.random;
  if (cfg.mode === 'free') {
    s.free = { answered: [], log: [], timeLimitMin: cfg.timeLimitMin, ended: null };
    return s;
  }
  let sorted: number[];
  if (cfg.mode === 'cross') {
    sorted = buildCrossingPool(data, await loadCrossings(), cfg.districts, cfg.tier);
  } else if (cfg.practice) {
    sorted = mistakeRoads(data).sort((a, b) => b.imp - a.imp).map((r) => r.id);
  } else {
    sorted = orderedPicks(buildPool(data, cfg.districts, cfg.tier), rnd).map((r) => r.id);
  }
  const n = cfg.count === 'all' ? sorted.length : Math.min(cfg.count, sorted.length);
  s.quiz = { count: cfg.count, queue: spreadByImportance(sorted, n, rnd), idx: 0, results: [], revealed: false, ended: false };
  return s;
}

/**
 * 同名的路（不同地方的同名路）只出一題，任何一條都算對。從同名的幾條裡隨機挑一條，
 * 但跳過明顯比較短的殘段（看路猜名時太短會看不出來）。回傳依重要度由高到低排好。
 */
export function orderedPicks(pool: RoadEntry[], rnd: () => number = Math.random): RoadEntry[] {
  const byKey = new Map<string, RoadEntry[]>();
  for (const r of pool) byKey.set(r.key, [...(byKey.get(r.key) ?? []), r]);
  const pick = (list: RoadEntry[]) => {
    const max = Math.max(...list.map((r) => r.len));
    const ok = list.filter((r) => r.len >= max * 0.25);
    return ok[Math.floor(rnd() * ok.length)];
  };
  return [...byKey.values()].map(pick).sort((a, b) => b.imp - a.imp || a.id - b.id);
}

/**
 * 由易到難：依重要度排好的題目切成 n 段，每段抽一題（前面的題目重要度高、越後面越難），
 * 再把題目分成四段，每段內打亂，免得順序太死板。
 */
export function spreadByImportance(sorted: number[], n: number, rnd: () => number = Math.random): number[] {
  if (n <= 0) return [];
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = Math.floor((i * sorted.length) / n), b = Math.max(a + 1, Math.floor(((i + 1) * sorted.length) / n));
    out.push(sorted[a + Math.floor(rnd() * (b - a))]);
  }
  const groups = Math.min(4, n);
  const res: number[] = [];
  for (let g = 0; g < groups; g++) {
    const part = out.slice(Math.floor((g * n) / groups), Math.floor(((g + 1) * n) / groups));
    for (let i = part.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [part[i], part[j]] = [part[j], part[i]]; }
    res.push(...part);
  }
  return res;
}

export function configOf(s: Session): StartConfig {
  return {
    mode: s.mode,
    districts: s.districts,
    tier: s.tier ?? 3,
    timeLimitMin: s.free?.timeLimitMin ?? 0,
    count: s.quiz?.count ?? 20,
  };
}

// ---------------------------------------------------------------------------
// 回饋：答對時在輸入框旁邊閃一下路名牌；其他情況只有一行字

class Feedback {
  el = h('div', { class: 'feedback', 'aria-live': 'polite' });
  private timer = 0;

  sign(name: string, en?: string, note?: string) {
    this.reset();
    const s = buildSign(name, en);
    s.classList.add('sign-pop');
    const wrap = h('div', { class: 'sign-wrap' }, s, note ? h('div', { class: 'sign-note' }, note) : null);
    this.el.append(wrap);
    this.timer = window.setTimeout(() => {
      wrap.classList.add('sign-out');
      this.timer = window.setTimeout(() => this.reset(), 260);
    }, note ? 2000 : 1500);
  }

  text(parts: (string | Node)[], tone: 'info' | 'bad' | 'hint' = 'info', holdMs = 0) {
    this.reset();
    this.el.append(h('div', { class: `fb-text fb-${tone}` }, ...parts));
    if (holdMs) this.timer = window.setTimeout(() => this.reset(), holdMs);
  }

  reset() {
    clearTimeout(this.timer);
    clear(this.el);
  }
}

// ---------------------------------------------------------------------------

export function startGame(root: HTMLElement, data: GameData, session: Session, handlers: GameHandlers): () => void {
  const mode: Mode = session.mode;
  const pool = buildPool(data, session.districts, session.tier ?? 3);
  const poolIds = pool.map((r) => r.id);
  const matcher = new Matcher(pool, data.aliases, data.allKeys);
  const cleanups: (() => void)[] = [];

  // ---- 版面 ----------------------------------------------------------------
  clear(root);
  const mapEl = h('div', { class: 'map' });
  const fitBtn = h('button', { class: 'map-btn', title: '回到全區', onclick: () => qm.fitAll(true) }, '回到全區');
  const tbProgress = h('div', { class: 'tb-progress mono' });
  const tbTimer = h('div', { class: 'tb-timer mono' });
  const menuBtn = h('button', { class: 'btn tb-menu', onclick: () => openSide(true) }, mode === 'free' ? '進度' : '清單');
  // 交卷：手機放在頂部右側，iPad／桌機放在側欄最上方（跟「已答」同一區）
  const confirmSubmit = () => {
    const left = pool.length - answered.size;
    if (!window.confirm(`確定交卷？還有 ${fmtInt(left)} 條沒答`)) { refocus(); return; }
    endFree('gaveup');
  };
  const tbSubmit = h('button', { class: 'btn tb-submit', onclick: confirmSubmit }, '交卷');
  const topbar = h('div', { class: 'topbar' }, tbProgress, tbTimer, mode === 'free' ? tbSubmit : null, menuBtn);
  const qbar = h('div', { class: 'qbar' });
  const feedback = new Feedback();
  const input = h('input', {
    class: 'answer', type: 'text', inputmode: 'text', enterkeyhint: 'send',
    autocomplete: 'off', autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false',
    placeholder: mode === 'free' ? '打路名' : '打出這條路的名字', 'aria-label': '路名',
  }) as HTMLInputElement;
  const submitBtn = h('button', { class: 'btn btn-primary', type: 'submit' }, '送出');
  const skipBtn = h('button', { class: 'btn', type: 'button', onclick: () => skip() }, '跳過');
  const nextBtn = h('button', { class: 'btn btn-primary', type: 'button', onclick: () => next() }, '下一題');
  const form = h('form', { class: 'input-row', onsubmit: (e: Event) => { e.preventDefault(); submit(); } });
  if (mode !== 'locate') form.append(input, submitBtn);
  if (mode !== 'free') form.append(skipBtn, nextBtn);
  [submitBtn, skipBtn, nextBtn, fitBtn, menuBtn, tbSubmit].forEach(keepFocus);
  const endRow = h('div', { class: 'input-row end-row', hidden: true },
    h('button', { class: 'btn btn-primary', type: 'button', onclick: () => handlers.onRestart(configOf(session)) }, '再玩一次'),
    h('button', { class: 'btn', type: 'button', onclick: () => handlers.onExit() }, '回開始畫面'),
  );
  const showEndRow = () => { form.hidden = true; endRow.hidden = false; };
  // 同名的路在好幾個地方：打完路名後在輸入框上面讓玩家選是哪裡
  const picker = h('div', { class: 'picker', hidden: true, role: 'group', 'aria-label': '選是哪裡的路' });
  const dock = h('div', { class: 'dock' }, feedback.el, picker, form, endRow);
  const sideBody = h('div', { class: 'side-body' });
  const sideClose = h('button', { class: 'btn side-close', onclick: () => openSide(false) }, '關閉');
  const side = h('aside', { class: 'side' },
    h('div', { class: 'side-head' },
      h('div', { class: 'side-mode' }, MODE_LABEL[mode]),
      h('div', { class: 'side-area' }, districtSummary(session.districts, data.districts.length)),
      sideClose,
    ),
    sideBody,
  );
  const game = h('div', { class: `game mode-${mode}` },
    h('div', { class: 'game-main' }, topbar, qbar, h('div', { class: 'map-wrap' }, mapEl, fitBtn), dock),
    side,
  );
  root.append(game);

  const openSide = (open: boolean) => {
    game.classList.toggle('side-open', open);
    if (!open) refocus();
  };

  const qm = new QuizMap(mapEl, data);
  cleanups.push(() => qm.destroy());
  if (import.meta.env.DEV) (window as any).__qm = qm; // 測試用
  qm.setPool(session.districts, poolIds).then(() => {
    restoreMap();
  });
  // 飛到一條路：下面扣掉鍵盤、輸入列、路名牌擋住的高度，路才會落在看得到的地方
  const visiblePad = () => {
    const rect = mapEl.getBoundingClientRect();
    const vv = window.visualViewport;
    const viewBottom = vv ? vv.offsetTop + vv.height : window.innerHeight; // 鍵盤上緣
    const dockTop = dock.getBoundingClientRect().top; // 輸入列上緣
    const covered = Math.max(0, rect.bottom - Math.min(viewBottom, dockTop));
    const fbH = feedback.el.getBoundingClientRect().height;
    return { top: 24, left: 24, right: 24, bottom: covered + (fbH ? fbH + 8 : 0) + 24 };
  };
  const flyTo = (r: RoadEntry) => {
    qm.flyToRoad(r.id, visiblePad());
    qm.flash([r.id]);
  };
  let autoFly = store.prefs().autoFly ?? true;
  const initial = districtBounds(data, session.districts);
  qm.map.jumpTo(qm.map.cameraForBounds([[initial[0], initial[1]], [initial[2], initial[3]]], { padding: 24 }) ?? {});

  // 輸入框永遠保持 focus（桌機）；手機上只在原本就有 focus 時補回來
  let hadFocus = false;
  const refocus = () => {
    if (mode === 'locate') return;
    if (game.classList.contains('side-open') && !isWide()) return;
    if (!isCoarse() || hadFocus) input.focus({ preventScroll: true });
  };
  input.addEventListener('focus', () => (hadFocus = true));
  qm.map.on('mouseup', () => setTimeout(refocus, 0));
  qm.map.on('touchend', () => setTimeout(refocus, 0));

  // 手機鍵盤：容器變矮時保持地圖上緣不動
  cleanups.push(onViewportChange(() => qm.resizeKeepTop()));
  const ro = new ResizeObserver(() => qm.resizeKeepTop());
  ro.observe(mapEl);
  cleanups.push(() => ro.disconnect());

  // ---- 計時 ----------------------------------------------------------------
  let saveTick = 0;
  let lastT = performance.now();
  const ended = () => (session.free ? session.free.ended !== null : session.quiz!.ended);
  const timer = window.setInterval(() => {
    const now = performance.now();
    const dt = now - lastT;
    lastT = now;
    if (document.visibilityState !== 'visible' || ended()) return;
    session.elapsedMs += Math.min(dt, 2000);
    renderTimer();
    if (session.free && session.free.timeLimitMin && session.elapsedMs >= session.free.timeLimitMin * 60000) {
      endFree('timeup');
    }
    if (++saveTick % 5 === 0) persist();
  }, 1000);
  cleanups.push(() => clearInterval(timer));
  const onHide = () => persist();
  window.addEventListener('pagehide', onHide);
  document.addEventListener('visibilitychange', onHide);
  cleanups.push(() => { window.removeEventListener('pagehide', onHide); document.removeEventListener('visibilitychange', onHide); });

  const renderTimer = () => {
    if (session.free?.timeLimitMin) {
      const left = session.free.timeLimitMin * 60000 - session.elapsedMs;
      tbTimer.textContent = fmtClock(left);
      tbTimer.classList.toggle('tb-low', left < 60000 && !ended());
    } else {
      tbTimer.textContent = fmtClock(session.elapsedMs);
    }
    sideTimer.textContent = tbTimer.textContent;
  };
  const sideTimer = h('span', { class: 'mono' });

  const persist = () => {
    if (ended()) store.clearSession();
    else store.saveSession(session);
  };

  // ---- 鍵盤快捷鍵 ----------------------------------------------------------
  const onKey = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) return; // 注音／倉頡選字中
    if (picking && /^[1-9]$/.test(e.key) && !input.value && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // 選地方：按數字鍵（輸入框是空的時候）
      const r = picking[Number(e.key) - 1];
      if (r && !answered.has(r.id)) { e.preventDefault(); choosePlace(r); }
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      if (game.classList.contains('side-open') && !isWide()) { openSide(false); return; }
      if (picking) { closePicker(); return; }
      if (mode === 'free') { input.value = ''; feedback.reset(); }
      else skip();
    } else if (e.key === 'Tab') {
      e.preventDefault();
      if (mode !== 'free') next(true);
      else refocus();
    } else if (e.key === 'Enter' && mode === 'locate') {
      e.preventDefault();
      next();
    }
  };
  document.addEventListener('keydown', onKey);
  cleanups.push(() => document.removeEventListener('keydown', onKey));

  // =========================================================================
  // 模式 1：自由輸入
  // =========================================================================
  const answered = new Set<number>(session.free?.answered ?? []);
  const districtTotals = new Map<string, number>();
  for (const r of pool) for (const d of r.districts) if (session.districts.includes(d)) districtTotals.set(d, (districtTotals.get(d) ?? 0) + 1);

  const freeSide = {
    big: h('div', { class: 'big mono' }),
    pct: h('div', { class: 'big-pct mono' }),
    bar: h('div', { class: 'bar' }, h('div', { class: 'bar-fill' })),
    districts: h('div', { class: 'dlist' }),
    recent: h('ol', { class: 'rlist' }),
    actions: h('div', { class: 'side-actions' }),
  };

  const districtRows = () => {
    clear(freeSide.districts);
    const counts = new Map<string, number>();
    for (const id of answered) {
      const r = data.byId.get(id);
      if (r) for (const d of r.districts) counts.set(d, (counts.get(d) ?? 0) + 1);
    }
    for (const d of session.districts) {
      const tot = districtTotals.get(d) ?? 0;
      const got = counts.get(d) ?? 0;
      freeSide.districts.append(h('div', { class: 'drow' },
        h('span', { class: 'drow-name' }, d),
        h('span', { class: 'drow-bar' }, h('span', { class: 'drow-fill', style: `width:${tot ? (got / tot) * 100 : 0}%` })),
        h('span', { class: 'drow-num mono' }, `${got}/${tot}`),
        h('span', { class: 'drow-pct mono' }, fmtPct(got, tot)),
      ));
    }
  };

  const roadButton = (r: RoadEntry, extra?: string, kind: 'target' | 'correct' = 'target') => {
    const b = h('button', {
      class: 'item',
      onclick: () => {
        if (!isWide()) openSide(false);
        if (mode === 'free' && kind === 'correct') {
          qm.focus([]);
          requestAnimationFrame(() => flyTo(r));
        } else {
          qm.focus([{ id: r.id, kind }]);
          requestAnimationFrame(() => { qm.flyToRoad(r.id, visiblePad()); qm.flash([r.id]); });
        }
      },
    }, h('span', { class: 'item-name' }, r.name), h('span', { class: 'item-meta' }, extra ?? r.districts.join('、')));
    keepFocus(b);
    return b;
  };

  const renderFree = () => {
    const st = session.free!;
    const total = pool.length;
    const got = answered.size;
    tbProgress.textContent = `${fmtInt(got)}/${fmtInt(total)}　${fmtPct(got, total)}`;
    freeSide.big.textContent = `${fmtInt(got)} / ${fmtInt(total)}`;
    freeSide.pct.textContent = fmtPct(got, total);
    (freeSide.bar.firstChild as HTMLElement).style.width = `${total ? (got / total) * 100 : 0}%`;
    districtRows();
    clear(freeSide.recent);
    const shown = new Set<number>();
    for (const id of st.log) {
      if (shown.has(id)) continue;
      shown.add(id);
      const r = data.byId.get(id);
      if (!r) continue;
      freeSide.recent.append(h('li', {}, roadButton(r, undefined, 'correct')));
      if (shown.size >= 200) break;
    }
    if (!st.log.length) freeSide.recent.append(h('li', { class: 'note' }, '還沒有答對的路。'));
    clear(freeSide.actions);
    if (st.ended) {
      freeSide.actions.append(
        h('button', { class: 'btn btn-primary', onclick: () => handlers.onRestart(configOf(session)) }, '再玩一次'),
        h('button', { class: 'btn', onclick: () => handlers.onExit() }, '回開始畫面'),
      );
    } else {
      const fly = h('input', { type: 'checkbox', checked: autoFly }) as HTMLInputElement;
      fly.addEventListener('change', () => { autoFly = fly.checked; store.savePrefs({ autoFly }); refocus(); });
      const leave = h('button', { class: 'btn btn-quiet', onclick: () => { persist(); handlers.onExit(); } }, '離開（進度會保留）');
      freeSide.actions.append(h('label', { class: 'toggle' }, fly, '答對後自動飛過去'), leave);
    }
  };

  const buildFreeSide = () => {
    clear(sideBody);
    const st = session.free!;
    const sideSubmit = st.ended ? null : h('button', { class: 'btn btn-primary side-submit', onclick: confirmSubmit }, '交卷');
    if (sideSubmit) keepFocus(sideSubmit);
    const head = h('section', { class: 'side-sec side-top' },
      h('div', { class: 'side-label' }, '已答', st.timeLimitMin ? h('span', { class: 'side-timer' }, '剩下 ', sideTimer) : h('span', { class: 'side-timer' }, sideTimer)),
      h('div', { class: 'side-top-row' }, h('div', {}, freeSide.big, freeSide.pct), sideSubmit),
      freeSide.bar,
    );
    // 各區進度：交卷前後都一直顯示（已答／總數／百分比）
    const dist = h('section', { class: 'side-sec' },
      h('div', { class: 'side-label' }, `各區（${session.districts.length}）`), freeSide.districts);
    sideBody.append(head, dist);
    if (st.ended) sideBody.append(missedSection());
    sideBody.append(
      h('section', { class: 'side-sec' }, h('div', { class: 'side-label' }, '已答清單'), freeSide.recent),
      freeSide.actions,
    );
    renderFree();
  };

  const missedSection = () => {
    const missed = pool.filter((r) => !answered.has(r.id));
    const st = session.free!;
    const title = st.ended === 'done' ? '全部答完了' : st.ended === 'timeup' ? '時間到' : '已交卷';
    const sec = h('section', { class: 'side-sec result-sec' },
      h('div', { class: 'result-title' }, title),
      h('div', { class: 'result-line' }, '沒答到 ', h('span', { class: 'mono' }, fmtInt(missed.length)), ' 條，地圖上橘紅色的線就是，路名直接寫在線上。點下面的區展開，點路名飛過去。'),
    );
    // 依區分組，每組可展開
    for (const d of session.districts) {
      const list = missed.filter((r) => r.districts.includes(d));
      if (!list.length) continue;
      const ul = h('ul', { class: 'mlist' });
      const det = h('details', { class: 'mgroup' }, h('summary', {}, `${d} 沒答到 `, h('span', { class: 'mono' }, fmtInt(list.length)), ' 條'), ul);
      det.addEventListener('toggle', () => {
        if (det.open && !ul.childElementCount) {
          list.slice().sort((a, b) => a.key.localeCompare(b.key, 'zh-Hant'))
            .forEach((r) => ul.append(h('li', {}, roadButton(r))));
        }
      }, { once: false });
      sec.append(det);
    }
    return sec;
  };

  const endFree = (why: 'gaveup' | 'timeup' | 'done') => {
    const st = session.free!;
    if (st.ended) return;
    st.ended = why;
    closePicker();
    const missed = poolIds.filter((id) => !answered.has(id));
    qm.setState(missed, 'missed');
    input.disabled = true;
    submitBtn.disabled = true;
    feedback.text([why === 'done' ? '全部答完了。' : why === 'timeup' ? '時間到。' : '已交卷。', `答出 ${fmtInt(answered.size)} / ${fmtInt(pool.length)}`], 'info', 4000);
    tbSubmit.hidden = true;
    qm.showLabels();
    store.pushHistory({
      mode, districts: session.districts.length, label: districtSummary(session.districts, data.districts.length),
      correct: answered.size, total: pool.length, at: Date.now(), ms: Math.round(session.elapsedMs),
    });
    store.clearSession();
    buildFreeSide();
    renderTimer();
    showEndRow();
    if (!isWide()) openSide(true);
  };

  /** 答對一條路：亮起來、閃一下、跳路名牌 */
  const answerRoad = (r: RoadEntry) => {
    const st = session.free!;
    answered.add(r.id);
    st.answered = [...answered];
    st.log.unshift(r.id);
    qm.setState([r.id], 'answered');
    const en = r.en ?? matcher.roadsWithKey(r.key).find((o) => o.en)?.en;
    const notes: string[] = [];
    if (r.segs.length > 1) notes.push(segRange(r.segs));
    if (matcher.countKey(r.key) > 1) notes.push(placeLabel(r));
    feedback.sign(r.name, en, notes.join('・') || undefined);
    // 路名牌出現之後再算留白，飛過去的路才不會被路名牌擋住
    if (autoFly) flyTo(r); else qm.flash([r.id]);
    renderFree();
    persist();
    if (answered.size === pool.length) endFree('done');
  };

  let picking: RoadEntry[] | null = null;
  const closePicker = () => {
    picking = null;
    picker.hidden = true;
    clear(picker);
  };
  const choosePlace = (r: RoadEntry) => {
    closePicker();
    answerRoad(r);
    refocus();
  };
  const openPicker = (name: string, roads: RoadEntry[]) => {
    const order = new Map(data.districts.map((d, i) => [d.name, i]));
    const first = (r: RoadEntry) => Math.min(...r.districts.map((d) => order.get(d) ?? 99));
    picking = roads.slice().sort((a, b) => first(a) - first(b));
    clear(picker);
    const cancel = h('button', { class: 'btn btn-quiet picker-cancel', type: 'button', onclick: () => { closePicker(); refocus(); } }, '取消');
    keepFocus(cancel);
    const opts = h('div', { class: 'picker-opts' });
    picking.forEach((r, i) => {
      const done = answered.has(r.id);
      const b = h('button', {
        class: 'pick', type: 'button', disabled: done,
        'aria-label': `${placeLabel(r)}${done ? '（已答）' : ''}`,
        onclick: () => choosePlace(r),
      },
      i < 9 ? h('span', { class: 'pick-no mono' }, String(i + 1)) : null,
      h('span', { class: 'pick-name' }, placeLabel(r)),
      done ? h('span', { class: 'pick-done' }, '已答') : null);
      keepFocus(b);
      opts.append(b);
    });
    picker.append(
      h('div', { class: 'picker-head' },
        h('div', { class: 'picker-q' }, h('b', {}, name), ` 有 ${picking.length} 條，你說的是哪裡的？`),
        cancel),
      opts,
    );
    picker.hidden = false;
  };

  const submitFree = () => {
    const st = session.free!;
    if (st.ended) return;
    const raw = input.value;
    const res = matcher.lookup(raw);
    if (res.kind === 'empty') return;
    closePicker();
    switch (res.kind) {
      case 'match': {
        input.value = '';
        const fresh = res.roads.filter((r) => !answered.has(r.id));
        if (!fresh.length) {
          feedback.text([res.roads.length > 1 ? `${res.name}（${res.roads.length} 條）都答過了` : `${res.name} 答過了`], 'info', 2200);
          qm.flash(res.roads.map((r) => r.id));
          return;
        }
        feedback.reset();
        if (res.roads.length === 1) answerRoad(res.roads[0]);
        else openPicker(res.name, res.roads);
        return;
      }
      case 'outside':
        feedback.text([`「${raw.trim()}」不在這次選的區域`], 'bad', 2600);
        input.select();
        return;
      case 'none':
        feedback.text([`題庫裡沒有「${raw.trim()}」`], 'bad', 2600);
        input.select();
        return;
    }
  };

  // =========================================================================
  // 模式 2、3：一題一題
  // =========================================================================
  const quizSide = {
    big: h('div', { class: 'big mono' }),
    sub: h('div', { class: 'big-pct mono' }),
    list: h('ol', { class: 'rlist' }),
    actions: h('div', { class: 'side-actions' }),
  };
  const current = () => data.byId.get(session.quiz!.queue[session.quiz!.idx]);

  const resultMeta = (r: QResult) => {
    if (r.skipped) return '跳過';
    if (mode === 'guess') return r.ok ? '答對' : `你打：${r.given ?? ''}`;
    if (r.ok) return '答對';
    if (r.clicked == null) return '點到空地';
    return `你點到：${data.byId.get(r.clicked)?.name ?? ''}`;
  };

  const resultButton = (r: QResult) => {
    const road = data.byId.get(r.id)!;
    const b = h('button', {
      class: `item ${r.ok ? 'item-ok' : 'item-bad'}`,
      onclick: () => {
        const items: { id: number; kind: 'target' | 'correct' | 'wrong' }[] = [{ id: r.id, kind: r.ok ? 'correct' : 'target' }];
        if (mode === 'locate' && !r.ok && r.clicked != null) items.push({ id: r.clicked, kind: 'wrong' });
        qm.focus(items);
        qm.fitRoads(items.map((i) => i.id), { animate: true, context: 0.12 });
        if (!isWide()) openSide(false);
      },
    },
    h('span', { class: 'item-mark mono' }, r.ok ? '對' : '錯'),
    h('span', { class: 'item-name' }, road.name),
    h('span', { class: 'item-meta' }, resultMeta(r)));
    keepFocus(b);
    return b;
  };

  const renderQuiz = () => {
    const q = session.quiz!;
    const done = q.results.length;
    const ok = q.results.filter((r) => r.ok).length;
    const n = q.queue.length;
    if (q.ended) {
      tbProgress.textContent = `答對 ${ok}/${n}　${fmtPct(ok, n)}`;
      quizSide.big.textContent = fmtPct(ok, n);
      quizSide.sub.textContent = `答對 ${ok} / ${n}`;
    } else {
      tbProgress.textContent = `第 ${Math.min(q.idx + 1, n)}/${n} 題　對 ${ok}`;
      quizSide.big.textContent = `${Math.min(q.idx + 1, n)} / ${n}`;
      quizSide.sub.textContent = `答對 ${ok}　${done ? fmtPct(ok, done) : ''}`;
    }
    clear(quizSide.list);
    const items = q.ended ? q.results.filter((r) => !r.ok) : q.results.slice().reverse();
    for (const r of items) quizSide.list.append(h('li', {}, resultButton(r)));
    if (!items.length) quizSide.list.append(h('li', { class: 'note' }, q.ended ? '全對，沒有錯題。' : '還沒有作答。'));
    clear(quizSide.actions);
    if (q.ended) {
      quizSide.actions.append(
        h('button', { class: 'btn btn-primary', onclick: () => handlers.onRestart(configOf(session)) }, '再玩一次'),
        h('button', { class: 'btn', onclick: () => handlers.onExit() }, '回開始畫面'),
      );
    } else {
      let armed = false;
      const stop = h('button', {
        class: 'btn',
        onclick: () => {
          if (!armed) { armed = true; stop.textContent = '確定結束？再按一次'; stop.classList.add('btn-armed'); return; }
          endQuiz();
        },
      }, '結束這局');
      keepFocus(stop);
      quizSide.actions.append(stop, h('button', { class: 'btn btn-quiet', onclick: () => { persist(); handlers.onExit(); } }, '離開（進度會保留）'));
    }
    skipBtn.hidden = q.ended || q.revealed;
    nextBtn.hidden = q.ended || !q.revealed;
    submitBtn.hidden = q.ended || q.revealed;
    input.disabled = q.ended;
  };

  const buildQuizSide = () => {
    clear(sideBody);
    const q = session.quiz!;
    sideBody.append(
      h('section', { class: 'side-sec' },
        h('div', { class: 'side-label' }, q.ended ? '正確率' : '題目', h('span', { class: 'side-timer' }, sideTimer)),
        quizSide.big, quizSide.sub,
      ),
      h('section', { class: 'side-sec' }, h('div', { class: 'side-label' }, q.ended ? '答錯清單（點了看位置）' : '作答紀錄'), quizSide.list),
      quizSide.actions,
    );
    renderQuiz();
  };

  const renderQbar = () => {
    const q = session.quiz!;
    clear(qbar);
    if (q.ended) {
      const ok = q.results.filter((r) => r.ok).length;
      qbar.append(h('div', { class: 'qbar-done' }, '結束。答對 ', h('span', { class: 'mono' }, `${ok}/${q.queue.length}`), '，正確率 ', h('span', { class: 'mono' }, fmtPct(ok, q.queue.length))));
      return;
    }
    const r = current();
    if (!r) return;
    if (mode === 'locate') {
      const dup = matcher.countKey(r.key) > 1;
      qbar.append(
        h('div', { class: 'qbar-label' }, '在地圖上點出'),
        h('div', { class: 'qbar-name' }, r.name),
      );
      if (dup) qbar.append(h('div', { class: 'qbar-hint' }, `（${placeLabel(r)}的這一條；別的地方的同名路也算對）`));
    } else {
      qbar.append(h('div', { class: 'qbar-label' }, '深色的這條路叫什麼？'));
    }
  };

  const showQuestion = (restoring = false) => {
    const q = session.quiz!;
    renderQbar();
    renderQuiz();
    const r = current();
    if (!r || q.ended) return;
    if (!restoring) { input.value = ''; feedback.reset(); }
    if (mode === 'guess') {
      qm.focus([{ id: r.id, kind: q.revealed && q.results.at(-1)?.ok ? 'correct' : 'target' }]);
      // 留大片四周，看得到附近的大路當參考
      qm.fitRoads([r.id], { context: 0.3, maxZoom: 15.5 });
    } else {
      if (!q.revealed) { qm.focus([]); qm.fitAll(false); }
      else {
        const last = q.results.at(-1)!;
        const items: { id: number; kind: 'correct' | 'wrong' }[] = [{ id: last.ok && last.clicked != null ? last.clicked : r.id, kind: 'correct' }];
        if (!last.ok && last.clicked != null) items.push({ id: last.clicked, kind: 'wrong' });
        qm.focus(items);
        qm.fitRoads(items.map((i) => i.id), { context: 0.12 });
      }
    }
    if (restoring && q.revealed) revealFeedback(q.results.at(-1)!);
    refocus();
  };

  const revealFeedback = (res: QResult) => {
    const r = data.byId.get(res.id)!;
    if (res.ok) { feedback.sign(r.name, r.en); return; }
    if (mode === 'guess') {
      feedback.text([res.skipped ? '跳過。' : '不對。', '答案是 ', h('b', {}, r.name)], 'bad');
    } else if (res.skipped) {
      feedback.text(['跳過。', h('b', {}, r.name), ' 在這裡'], 'bad');
    } else if (res.clicked == null) {
      feedback.text(['你點的地方沒有題目裡的路。', h('b', {}, r.name), ' 在這裡'], 'bad');
    } else {
      feedback.text(['你點到的是 ', h('b', {}, data.byId.get(res.clicked)?.name ?? ''), '。正確的路在這裡'], 'bad');
    }
  };

  const record = (res: QResult) => {
    const q = session.quiz!;
    q.results.push(res);
    q.revealed = true;
    revealFeedback(res);
    renderQuiz();
    persist();
  };

  const submitGuess = () => {
    const q = session.quiz!;
    if (q.ended) return;
    if (q.revealed) { next(); return; }
    const r = current()!;
    const raw = input.value;
    const key = matcher.keyOf(raw);
    if (!key) return;
    // 打路名就好，有沒有打段號都算
    const ok = key === r.key;
    record({ id: r.id, ok, given: raw.trim() });
    if (ok) { qm.focus([{ id: r.id, kind: 'correct' }]); qm.flash([r.id]); }
  };

  const clickLocate = (x: number, y: number) => {
    const q = session.quiz!;
    if (q.ended || q.revealed) return;
    const r = current()!;
    const tol = isCoarse() ? 18 : 12;
    const hit = qm.nearestRoad(x, y, tol);
    const clicked = hit ? hit.id : null;
    const ok = clicked !== null && data.byId.get(clicked)!.key === r.key;
    record({ id: r.id, ok, clicked });
    if (ok) {
      qm.focus([{ id: clicked!, kind: 'correct' }]);
      qm.flash([clicked!]);
    } else {
      const items: { id: number; kind: 'correct' | 'wrong' }[] = [{ id: r.id, kind: 'correct' }];
      if (clicked !== null) items.push({ id: clicked, kind: 'wrong' });
      qm.focus(items);
      // 鏡頭飛過去：同時看得到你點的路和正確的路
      qm.fitRoads(items.map((i) => i.id), { animate: true, context: 0.12 });
    }
  };

  const skip = () => {
    if (mode === 'free') return;
    const q = session.quiz!;
    if (q.ended) return;
    if (q.revealed) { next(); return; }
    const r = current()!;
    record({ id: r.id, ok: false, skipped: true });
    if (mode === 'locate') {
      qm.focus([{ id: r.id, kind: 'correct' }]);
      qm.fitRoads([r.id], { animate: true, context: 0.12 });
    }
  };

  const next = (skipIfUnanswered = false) => {
    if (mode === 'free') return;
    const q = session.quiz!;
    if (q.ended) return;
    if (!q.revealed) {
      if (!skipIfUnanswered) return;
      q.results.push({ id: current()!.id, ok: false, skipped: true });
    }
    q.idx++;
    q.revealed = false;
    if (q.idx >= q.queue.length) { endQuiz(); return; }
    persist();
    showQuestion();
  };

  const endQuiz = () => {
    const q = session.quiz!;
    if (q.ended) return;
    q.ended = true;
    q.revealed = false;
    const ok = q.results.filter((r) => r.ok).length;
    store.pushHistory({
      mode, districts: session.districts.length, label: districtSummary(session.districts, data.districts.length),
      correct: ok, total: q.queue.length, at: Date.now(), ms: Math.round(session.elapsedMs),
    });
    store.clearSession();
    qm.focus([]);
    // 結束時把錯題標成深色，對的標綠色
    qm.setState(q.results.filter((r) => r.ok).map((r) => r.id), 'answered');
    qm.setState(q.results.filter((r) => !r.ok).map((r) => r.id), 'missed');
    qm.fitAll(true);
    qm.showLabels();
    feedback.reset();
    renderQbar();
    buildQuizSide();
    showEndRow();
    if (!isWide()) openSide(true);
  };

  if (mode === 'locate') {
    qm.map.on('click', (e) => clickLocate(e.point.x, e.point.y));
    qm.map.getCanvas().style.cursor = 'crosshair';
  }

  // ---- 共用 ----------------------------------------------------------------
  function submit() {
    if (mode === 'free') submitFree();
    else if (mode === 'guess') submitGuess();
    refocus();
  }

  // 交卷後點任何一條路：小卡寫完整路名、所屬區、有沒有答到
  qm.map.on('click', (e) => {
    if (!ended()) return;
    const hit = qm.nearestRoad(e.point.x, e.point.y, isCoarse() ? 18 : 12);
    if (!hit) return;
    const r = data.byId.get(hit.id);
    if (!r) return;
    let status: string, cls: string;
    if (mode === 'free') {
      const ok = answered.has(r.id);
      status = ok ? '答到了' : '沒答到'; cls = ok ? 'card-ok' : 'card-miss';
    } else {
      const res = session.quiz!.results.find((x) => x.id === r.id);
      status = !res ? '這局沒考這條' : res.ok ? '答對' : res.skipped ? '跳過' : '答錯';
      cls = !res ? '' : res.ok ? 'card-ok' : 'card-miss';
    }
    const seg = segRange(r.segs);
    qm.showCard([e.lngLat.lng, e.lngLat.lat], h('div', { class: 'card' },
      h('div', { class: 'card-name' }, r.name, seg ? h('span', { class: 'card-seg' }, seg) : null),
      h('div', { class: 'card-meta' }, r.districts.join('、')),
      h('div', { class: `card-status ${cls}` }, status),
    ));
  });

  function restoreMap() {
    if ((mode === 'free' && session.free!.ended) || (mode !== 'free' && session.quiz!.ended)) qm.showLabels();
    if (mode === 'free') {
      qm.setState(answered, 'answered');
      if (session.free!.ended) qm.setState(poolIds.filter((id) => !answered.has(id)), 'missed');
    } else if (session.quiz!.ended) {
      const q = session.quiz!;
      qm.setState(q.results.filter((r) => r.ok).map((r) => r.id), 'answered');
      qm.setState(q.results.filter((r) => !r.ok).map((r) => r.id), 'missed');
    } else {
      showQuestion(true);
    }
  }

  if (mode === 'free') {
    buildFreeSide();
    if (session.free!.ended) { input.disabled = true; submitBtn.disabled = true; tbSubmit.hidden = true; showEndRow(); }
  } else {
    buildQuizSide();
    renderQbar();
    if (session.quiz!.ended) showEndRow();
  }
  renderTimer();
  persist();
  setTimeout(refocus, 50);

  return () => {
    persist();
    cleanups.forEach((fn) => fn());
  };
}
