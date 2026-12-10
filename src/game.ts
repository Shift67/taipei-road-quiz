import { buildCrossingPool, buildPool, crossingInRange, districtBounds, isAreaToken, roadInRange, unitLabel, loadCrossings, placeLabel, segRange, TIER_LABEL, type Crossing, type GameData, type RoadEntry } from './data';
import { openShare } from './share';
import { seeded } from './daily';
import { QuizMap } from './map';
import { Matcher } from './match';
import { buildSign } from './sign';
import { MODE_LABEL, store, type Mode, type QResult, type Session } from './store';
import { districtSummary, type StartConfig } from './start';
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

export function startGame(root: HTMLElement, data: GameData, session: Session, handlers: GameHandlers, crossings: Crossing[] = []): () => void {
  const mode: Mode = session.mode;
  const tier = session.tier ?? 3;
  const quizLike = mode !== 'free';
  const pointing = mode === 'locate' || mode === 'cross';
  // 每日挑戰只能玩一次：「再玩一次」改成回首頁
  const restart = () => (session.daily ? handlers.onExit() : handlers.onRestart(configOf(session)));
  const pool = buildPool(data, session.districts, session.tier ?? 3);
  const poolIds = pool.map((r) => r.id);
  const matcher = new Matcher(pool, data.aliases, data.allKeys);
  const cleanups: (() => void)[] = [];

  // ---- 版面 ----------------------------------------------------------------
  clear(root);
  const mapEl = h('div', { class: 'map' });
  const fitBtn = h('button', { class: 'map-btn', title: '回到全區', onclick: () => qm.fitAll(true) }, '回到全區');
  // 捷運路網圖：輔助用，隨時可以切換，不影響成績
  let mrtOn = store.prefs().mrt ?? false;
  const mrtBtn = h('button', {
    class: 'map-btn', type: 'button', 'aria-pressed': String(mrtOn), title: '顯示或隱藏捷運路網圖',
    onclick: () => {
      mrtOn = !mrtOn;
      mrtBtn.setAttribute('aria-pressed', String(mrtOn));
      store.savePrefs({ mrt: mrtOn });
      void qm.showMrt(mrtOn);
    },
  }, '捷運');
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
    // 不准任何自動完成、選字建議（會直接洩漏答案）
    autocomplete: 'off', autocorrect: 'off', autocapitalize: 'off', spellcheck: 'false',
    name: 'q' + Math.random().toString(36).slice(2), 'aria-autocomplete': 'none', 'data-form-type': 'other', 'data-lpignore': 'true',
    placeholder: mode === 'free' ? '打路名' : '打出這條路的名字', 'aria-label': '路名',
  }) as HTMLInputElement;
  const submitBtn = h('button', { class: 'btn btn-primary', type: 'submit' }, '送出');
  const skipBtn = h('button', { class: 'btn', type: 'button', onclick: () => skip() }, '跳過');
  const nextBtn = h('button', { class: 'btn btn-primary', type: 'button', onclick: () => next() }, '下一題');
  const form = h('form', { class: 'input-row', autocomplete: 'off', onsubmit: (e: Event) => { e.preventDefault(); submit(); } });
  if (!pointing) form.append(input, submitBtn);
  if (quizLike) form.append(skipBtn);
  if (quizLike) form.append(nextBtn);
  [submitBtn, skipBtn, nextBtn, fitBtn, mrtBtn, menuBtn, tbSubmit].forEach(keepFocus);
  const endRow = h('div', { class: 'input-row end-row', hidden: true },
    h('button', { class: 'btn btn-primary', type: 'button', onclick: () => share() }, '分享成績'),
    session.daily ? null : h('button', { class: 'btn', type: 'button', onclick: restart }, '再玩一次'),
    h('button', { class: 'btn', type: 'button', onclick: () => handlers.onExit() }, '回首頁'),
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
      h('div', { class: 'side-area' }, session.daily ? `今日 10 題・${session.daily}` : `${TIER_LABEL[tier]}・${districtSummary(session.districts, data.districts.length)}`),
      sideClose,
    ),
    sideBody,
  );
  const game = h('div', { class: `game mode-${mode}` },
    h('div', { class: 'game-main' }, topbar, qbar, h('div', { class: 'map-wrap' }, mapEl, h('div', { class: 'map-btns' }, fitBtn, mrtBtn)), dock),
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
    if (mrtOn) void qm.showMrt(true);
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
    if (pointing) return;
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
      if (r && !answered.has(r.id)) { e.preventDefault(); togglePlace(r); }
      return;
    }
    if (picking && e.key === 'Enter' && !input.value) {
      // 選地方：Enter 確定（輸入框是空的時候）
      e.preventDefault();
      confirmPlaces();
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
      if (quizLike) next(true);
      else refocus();
    } else if (e.key === 'Enter' && pointing) {
      e.preventDefault();
      if (session.quiz!.revealed) next();
    }
  };
  document.addEventListener('keydown', onKey);
  cleanups.push(() => document.removeEventListener('keydown', onKey));

  // =========================================================================
  // 模式 1：自由輸入
  // =========================================================================
  const answered = new Set<number>(session.free?.answered ?? []);
  const districtTotals = new Map<string, number>();
  /** 這條路算不算這個範圍（區或生活圈）的 */
  const inUnit = (n: string, r: RoadEntry) => roadInRange([n], r);
  for (const n of session.districts) districtTotals.set(n, pool.filter((r) => inUnit(n, r)).length);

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
    const got_ = [...answered].map((id) => data.byId.get(id)).filter((r): r is RoadEntry => !!r);
    for (const d of session.districts) {
      const tot = districtTotals.get(d) ?? 0;
      const got = got_.filter((r) => inUnit(d, r)).length;
      freeSide.districts.append(h('div', { class: 'drow' },
        h('span', { class: 'drow-name' }, unitLabel(d)),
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
        h('button', { class: 'btn btn-primary', onclick: () => share() }, '分享成績'),
        h('button', { class: 'btn', onclick: restart }, '再玩一次'),
        h('button', { class: 'btn', onclick: () => handlers.onExit() }, '回首頁'),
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
      h('div', { class: 'result-line' }, '沒答到 ', h('span', { class: 'mono' }, fmtInt(missed.length)), ' 條，地圖上橘紅色虛線就是，路名直接寫在線上。點下面的區展開，點路名飛過去。'),
    );
    // 依區分組，每組可展開
    for (const d of session.districts) {
      const list = missed.filter((r) => inUnit(d, r));
      if (!list.length) continue;
      const ul = h('ul', { class: 'mlist' });
      const det = h('details', { class: 'mgroup' }, h('summary', {}, `${unitLabel(d)} 沒答到 `, h('span', { class: 'mono' }, fmtInt(list.length)), ' 條'), ul);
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
      correct: answered.size, total: pool.length, at: Date.now(), ms: Math.round(session.elapsedMs), tier,
    });
    // 各區熟練度：首頁的區域縮圖用顏色深淺顯示
    const got = new Map<string, number>();
    for (const id of answered) for (const d of data.byId.get(id)?.districts ?? []) got.set(d, (got.get(d) ?? 0) + 1);
    store.saveMastery(tier, Object.fromEntries(session.districts.filter((d) => !isAreaToken(d))
      .map((d) => [d, (got.get(d) ?? 0) / Math.max(1, districtTotals.get(d) ?? 0)])));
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

  /** 一次答對好幾條（同名路複選）：全部亮起來，鏡頭框住全部 */
  const answerRoads = (rs: RoadEntry[]) => {
    if (rs.length === 1) { answerRoad(rs[0]); return; }
    const st = session.free!;
    for (const r of rs) { answered.add(r.id); st.log.unshift(r.id); }
    st.answered = [...answered];
    const ids = rs.map((r) => r.id);
    qm.setState(ids, 'answered');
    const r0 = rs[0];
    const en = r0.en ?? matcher.roadsWithKey(r0.key).find((o) => o.en)?.en;
    feedback.sign(r0.name, en, `${rs.length} 個地方`);
    if (autoFly) qm.flyToRoads(ids, visiblePad());
    qm.flash(ids);
    renderFree();
    persist();
    if (answered.size === pool.length) endFree('done');
  };

  // 同名的路在好幾個地方：可以複選，按「確定」一次答掉
  let picking: RoadEntry[] | null = null;
  const chosen = new Set<number>();
  const closePicker = () => {
    picking = null;
    chosen.clear();
    picker.hidden = true;
    clear(picker);
  };
  let drawPicks = () => {};
  const togglePlace = (r: RoadEntry) => {
    if (chosen.has(r.id)) chosen.delete(r.id); else chosen.add(r.id);
    drawPicks();
  };
  const confirmPlaces = () => {
    if (!picking || !chosen.size) return;
    const rs = picking.filter((r) => chosen.has(r.id) && !answered.has(r.id));
    closePicker();
    if (rs.length) answerRoads(rs);
    refocus();
  };
  const openPicker = (name: string, roads: RoadEntry[]) => {
    const order = new Map(data.districts.map((d, i) => [d.name, i]));
    const first = (r: RoadEntry) => Math.min(...r.districts.map((d) => order.get(d) ?? 99));
    picking = roads.slice().sort((a, b) => first(a) - first(b));
    chosen.clear();
    clear(picker);
    const open = picking.filter((r) => !answered.has(r.id));
    const cancel = h('button', { class: 'btn btn-quiet picker-cancel', type: 'button', onclick: () => { closePicker(); refocus(); } }, '取消');
    const all = h('button', {
      class: 'btn picker-all', type: 'button',
      onclick: () => {
        const everything = open.every((r) => chosen.has(r.id));
        for (const r of open) everything ? chosen.delete(r.id) : chosen.add(r.id);
        drawPicks();
      },
    }, '全選');
    const ok = h('button', { class: 'btn btn-primary picker-ok', type: 'button', onclick: () => confirmPlaces() }, '確定') as HTMLButtonElement;
    for (const b of [cancel, all, ok]) keepFocus(b);
    const opts = h('div', { class: 'picker-opts', role: 'group', 'aria-label': `${name}：選一個或多個地方` });
    const btns = picking.map((r, i) => {
      const done = answered.has(r.id);
      const b = h('button', {
        class: 'pick', type: 'button', disabled: done, 'aria-pressed': 'false',
        'aria-label': `${placeLabel(r)}${done ? '（已答）' : ''}`,
        onclick: () => togglePlace(r),
      },
      i < 9 ? h('span', { class: 'pick-no mono' }, String(i + 1)) : null,
      h('span', { class: 'pick-name' }, placeLabel(r)),
      done ? h('span', { class: 'pick-done' }, '已答') : null);
      keepFocus(b);
      opts.append(b);
      return { r, b };
    });
    drawPicks = () => {
      for (const { r, b } of btns) b.setAttribute('aria-pressed', String(chosen.has(r.id)));
      ok.disabled = !chosen.size;
      ok.textContent = chosen.size > 1 ? `確定（${chosen.size}）` : '確定';
      all.textContent = open.length && open.every((r) => chosen.has(r.id)) ? '全不選' : '全選';
    };
    picker.append(
      h('div', { class: 'picker-head' },
        h('div', { class: 'picker-q' }, h('b', {}, name), ` 有 ${picking.length} 條，你說的是哪裡的？可以複選`),
        cancel),
      opts,
      h('div', { class: 'picker-foot' }, all, ok),
    );
    drawPicks();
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
  // 模式 2、3、交叉路口：一題一題
  // =========================================================================
  const quizSide = {
    big: h('div', { class: 'big mono' }),
    sub: h('div', { class: 'big-pct mono' }),
    list: h('ol', { class: 'rlist' }),
    actions: h('div', { class: 'side-actions' }),
  };
  const qid = () => session.quiz!.queue[session.quiz!.idx];
  const current = () => data.byId.get(qid());
  const currentCross = () => crossings[qid()];
  const crossName = (c: Crossing) => `${data.byId.get(c.a)?.name ?? ''} × ${data.byId.get(c.b)?.name ?? ''}`;

  /** 每題得分：答對 1 分；看路猜名每看一層提示打一次折（0.75、0.5、0.25） */
  const points = (r: QResult) => (r.ok ? Math.max(0.25, 1 - 0.25 * (r.hints ?? 0)) : 0);
  const scoreOf = () => session.quiz!.results.reduce((n, r) => n + points(r), 0);
  const fmtScore = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/0$/, ''));

  const resultMeta = (r: QResult) => {
    if (r.skipped) return '跳過';
    if (mode === 'guess') return r.ok ? (r.hints ? `答對（看了 ${r.hints} 層提示）` : '答對')
      : `你打：${r.given ?? ''}${r.miss === 'outside' ? '（不在範圍）' : r.miss === 'none' ? '（沒有這條路）' : ''}`;
    if (mode === 'cross') return r.ok ? `答對，差 ${r.clicked ?? 0} 公尺`
      : r.other ? `你點到：${r.other.roads.map((id) => data.byId.get(id)?.name ?? '').join(' × ')}` : '附近沒有路口';
    if (r.ok) return '答對';
    if (r.clicked == null) return '點到空地';
    return `你點到：${data.byId.get(r.clicked)?.name ?? ''}`;
  };

  const resultButton = (r: QResult) => {
    const name = mode === 'cross' ? crossName(crossings[r.id]) : data.byId.get(r.id)!.name;
    const b = h('button', {
      class: `item ${r.ok ? 'item-ok' : 'item-bad'}`,
      onclick: () => {
        showResult(r, true, false);
        if (!isWide()) openSide(false);
      },
    },
    h('span', { class: 'item-mark mono' }, r.ok ? '對' : '錯'),
    h('span', { class: 'item-name' }, name),
    h('span', { class: 'item-meta' }, resultMeta(r)));
    keepFocus(b);
    return b;
  };

  const renderQuiz = () => {
    const q = session.quiz!;
    const done = q.results.length;
    const ok = q.results.filter((r) => r.ok).length;
    const n = q.queue.length;
    const sc = fmtScore(scoreOf());
    const scored = mode === 'guess' && q.results.some((r) => r.ok && r.hints);
    if (q.ended) {
      tbProgress.textContent = scored ? `得分 ${sc}/${n}` : `答對 ${ok}/${n}　${fmtPct(ok, n)}`;
      quizSide.big.textContent = scored ? `${sc} / ${n}` : fmtPct(ok, n);
      quizSide.sub.textContent = scored ? `答對 ${ok} 題（看提示的打折）` : `答對 ${ok} / ${n}`;
    } else {
      tbProgress.textContent = `第 ${Math.min(q.idx + 1, n)}/${n} 題　${scored ? '得分 ' + sc : '對 ' + ok}`;
      quizSide.big.textContent = `${Math.min(q.idx + 1, n)} / ${n}`;
      quizSide.sub.textContent = `${scored ? '得分 ' + sc : '答對 ' + ok}　${done ? fmtPct(ok, done) : ''}`;
    }
    clear(quizSide.list);
    const items = q.ended ? q.results.filter((r) => !r.ok) : q.results.slice().reverse();
    for (const r of items) quizSide.list.append(h('li', {}, resultButton(r)));
    if (!items.length) quizSide.list.append(h('li', { class: 'note' }, q.ended ? '全對，沒有錯題。' : '還沒有作答。'));
    clear(quizSide.actions);
    if (q.ended) {
      quizSide.actions.append(h('button', { class: 'btn btn-primary', onclick: () => share() }, '分享成績'));
      if (!session.daily) quizSide.actions.append(h('button', { class: 'btn', onclick: restart }, '再玩一次'));
      quizSide.actions.append(h('button', { class: 'btn', onclick: () => handlers.onExit() }, '回首頁'));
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
        h('div', { class: 'side-label' }, q.ended ? (mode === 'guess' ? '成績' : '正確率') : '題目', h('span', { class: 'side-timer' }, sideTimer)),
        quizSide.big, quizSide.sub,
      ),
      h('section', { class: 'side-sec' }, h('div', { class: 'side-label' }, q.ended ? '答錯清單（點了看位置）' : '作答紀錄'), quizSide.list),
      quizSide.actions,
    );
    renderQuiz();
  };

  // ---- 看路猜名的提示：字數 → 最近的捷運站 → 第一個字 ------------------------
  const HINT_MAX = 3;
  const hintText = (r: RoadEntry, level: number) => {
    if (level === 1) {
      const m = r.name.match(/(大道|路|街)$/);
      const body = m ? r.name.slice(0, -m[1].length) : r.name;
      return `字數：${'□'.repeat([...body].length)}${m ? m[1] : ''}（${[...r.name].length} 個字）`;
    }
    if (level === 2) return r.st !== undefined && data.stations[r.st] ? `附近的捷運站：${data.stations[r.st].name}` : '附近沒有捷運站';
    return `第一個字：「${[...r.name][0]}」`;
  };
  const useHint = () => {
    const q = session.quiz!;
    if (q.revealed || q.ended) return;
    q.hint = Math.min(HINT_MAX, (q.hint ?? 0) + 1);
    persist();
    renderQbar();
    refocus();
  };

  const renderQbar = () => {
    const q = session.quiz!;
    clear(qbar);
    if (q.ended) {
      const ok = q.results.filter((r) => r.ok).length;
      qbar.append(h('div', { class: 'qbar-done' }, '結束。答對 ', h('span', { class: 'mono' }, `${ok}/${q.queue.length}`),
        mode === 'guess' ? h('span', {}, '，得分 ', h('span', { class: 'mono' }, fmtScore(scoreOf()))) : h('span', {}, '，正確率 ', h('span', { class: 'mono' }, fmtPct(ok, q.queue.length)))));
      return;
    }
    if (mode === 'cross') {
      const c = currentCross();
      if (!c) return;
      const ra = data.byId.get(c.a)!, rb = data.byId.get(c.b)!;
      qbar.append(
        h('div', { class: 'qbar-label' }, '點出路口'),
        h('div', { class: 'qbar-name' }, ra.name, h('span', { class: 'qbar-x' }, '×'), rb.name),
      );
      if (matcher.countKey(ra.key) > 1 || matcher.countKey(rb.key) > 1) {
        const ds = ra.districts.filter((d) => rb.districts.includes(d));
        qbar.append(h('div', { class: 'qbar-hint' }, `（${ds.join('・')}；別處同名的路口也算對）`));
      }
      return;
    }
    const r = current();
    if (!r) return;
    if (mode === 'locate') {
      qbar.append(
        h('div', { class: 'qbar-label' }, '在地圖上點出'),
        h('div', { class: 'qbar-name' }, r.name),
      );
      if (matcher.countKey(r.key) > 1) qbar.append(h('div', { class: 'qbar-hint' }, `（${placeLabel(r)}的這一條；別的地方的同名路也算對）`));
    } else {
      const lv = q.hint ?? 0;
      const btn = h('button', { class: 'btn btn-small hint-btn', type: 'button', onclick: useHint, disabled: q.revealed || lv >= HINT_MAX },
        lv >= HINT_MAX ? '沒有提示了' : `提示 ${lv + 1}/${HINT_MAX}`);
      keepFocus(btn);
      qbar.append(h('div', { class: 'qbar-row' }, h('div', { class: 'qbar-label' }, '深色的這條路叫什麼？'), btn));
      if (lv) {
        qbar.append(h('ol', { class: 'hints' }, ...Array.from({ length: lv }, (_, i) => h('li', {}, hintText(r, i + 1)))));
        if (!q.revealed) qbar.append(h('div', { class: 'qbar-hint' }, `答對得 ${fmtScore(Math.max(0.25, 1 - 0.25 * lv))} 分`));
      }
    }
  };

  // ---- 看名找路、交叉路口：點下去就送出 ----------------------------------------
  // 點擊和拖曳要分清楚：手指或滑鼠移動不到 8px、按住不到 300ms 才算點擊；雙指縮放、拖曳一律不算
  const TAP_MOVE_PX = 8, TAP_MS = 300;
  /** 揭曉後過一下才把鏡頭帶到正確答案（先看清楚自己點錯的地方） */
  let flyTimer = 0;
  const later = (fn: () => void, animate: boolean) => {
    clearTimeout(flyTimer);
    if (animate) flyTimer = window.setTimeout(fn, 900); else fn();
  };
  cleanups.push(() => clearTimeout(flyTimer));
  const clearMarks = () => {
    clearTimeout(flyTimer);
    qm.setMarker('pick', null);
    qm.setMarker('wrong', null);
    qm.setMarker('answer', null);
    qm.setTags([]);
  };

  const tapMap = (x: number, y: number, lngLat: [number, number], touch: boolean) => {
    const q = session.quiz!;
    if (q.ended || q.revealed) return;
    if (mode === 'cross') { answerCross(x, y, lngLat); return; }
    // 附近（手機 18px、桌機 12px）沒有題目道路：不算答題，什麼都不做
    const hit = qm.nearestRoad(x, y, touch ? 18 : 12);
    if (!hit) return;
    const r = current()!;
    const ok = data.byId.get(hit.id)!.key === r.key;
    record({ id: r.id, ok, clicked: hit.id, at: lngLat });
    showResult(q.results.at(-1)!, true, true);
  };

  if (pointing) {
    const box = qm.map.getCanvasContainer();
    const active = new Set<number>();
    let g: { id: number; x: number; y: number; t: number; bad: boolean } | null = null;
    box.addEventListener('pointerdown', (e) => {
      // isPrimary：這是新手勢的第一根手指（或滑鼠），之前記著的手指一定都已經放開了。
      // 縮放時偶爾有一根手指的放開事件沒送到地圖，不清掉的話之後每一下都會被當成第二根手指、永遠沒反應
      if (e.isPrimary) { active.clear(); g = null; }
      active.add(e.pointerId);
      if (active.size === 1) g = { id: e.pointerId, x: e.clientX, y: e.clientY, t: e.timeStamp, bad: false };
      else if (g) g.bad = true; // 第二根手指：縮放，不算
    });
    box.addEventListener('pointermove', (e) => {
      if (g && e.pointerId === g.id && Math.hypot(e.clientX - g.x, e.clientY - g.y) >= TAP_MOVE_PX) g.bad = true;
    });
    const end = (e: PointerEvent, cancel: boolean) => {
      if (!active.has(e.pointerId)) return;
      active.delete(e.pointerId);
      const cur = g;
      if (!cur) return;
      if (e.pointerId === cur.id) {
        // 時間用事件本身的時間戳：地圖正在畫、主執行緒忙的時候，處理器會晚執行，不能用執行當下的時間
        const isTap = !cancel && !cur.bad && active.size === 0 && e.timeStamp - cur.t < TAP_MS
          && Math.hypot(e.clientX - cur.x, e.clientY - cur.y) < TAP_MOVE_PX
          && box.contains(e.target as Node);
        g = null;
        if (isTap) {
          const rect = qm.map.getCanvas().getBoundingClientRect();
          const x = e.clientX - rect.left, y = e.clientY - rect.top;
          const ll = qm.map.unproject([x, y]);
          tapMap(x, y, [ll.lng, ll.lat], e.pointerType !== 'mouse');
        }
      }
    };
    // 放開、取消聽整個視窗：手指在地圖外放開也記得到
    const onUp = (e: PointerEvent) => end(e, false), onCancel = (e: PointerEvent) => end(e, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
    cleanups.push(() => { window.removeEventListener('pointerup', onUp, true); window.removeEventListener('pointercancel', onCancel, true); });
  }

  /** 公尺距離（小範圍近似） */
  const meters = (a: [number, number], b: [number, number]) => {
    const kx = 111320 * Math.cos((((a[1] + b[1]) / 2) * Math.PI) / 180);
    return Math.hypot((a[0] - b[0]) * kx, (a[1] - b[1]) * 110574);
  };
  const CROSS_OK_M = 150;
  /** 交叉路口：點在別的真實路口 20px 內，算「點到別的路口」 */
  const OTHER_CROSS_PX = 20;
  const inArea = (o: Crossing) => crossingInRange(data, session.districts, o);
  const poolSet = new Set(poolIds);
  /** 同一對路名的所有路口（很多地方都有中正路和中山路交叉，點到哪一個都算對） */
  const samePair = (c: Crossing) => {
    const ka = data.byId.get(c.a)!.key, kb = data.byId.get(c.b)!.key;
    return crossings.filter((o) => {
      if (!inArea(o)) return false; // 範圍外的路口看不到，不算
      const oa = data.byId.get(o.a)?.key, ob = data.byId.get(o.b)?.key;
      return (oa === ka && ob === kb) || (oa === kb && ob === ka);
    });
  };

  const answerCross = (x: number, y: number, lngLat: [number, number]) => {
    const c = currentCross();
    let best = Infinity;
    for (const o of samePair(c)) best = Math.min(best, meters(lngLat, [o.lon, o.lat]));
    if (best <= CROSS_OK_M) {
      record({ id: qid(), ok: true, clicked: Math.round(best), at: lngLat });
    } else {
      // 地圖上畫出來的路（題庫裡的路）交會的路口，20px 內最近的一個
      let near: Crossing | null = null, nd = OTHER_CROSS_PX;
      for (const o of crossings) {
        if (!inArea(o) || !poolSet.has(o.a) || !poolSet.has(o.b)) continue;
        if (Math.abs(o.lon - lngLat[0]) > 0.02 || Math.abs(o.lat - lngLat[1]) > 0.02) continue;
        const p = qm.project([o.lon, o.lat]);
        const d = Math.hypot(p.x - x, p.y - y);
        if (d <= nd) { nd = d; near = o; }
      }
      if (near) {
        // 三條路交會：同一個地方（30 公尺內）的路口都算進來
        const roads: number[] = [];
        for (const o of crossings) {
          if (!inArea(o) || !poolSet.has(o.a) || !poolSet.has(o.b)) continue;
          if (meters([o.lon, o.lat], [near.lon, near.lat]) > 30) continue;
          for (const id of [o.a, o.b]) if (!roads.some((r) => data.byId.get(r)!.key === data.byId.get(id)!.key)) roads.push(id);
        }
        record({ id: qid(), ok: false, clicked: Math.round(best), at: lngLat, other: { at: [near.lon, near.lat], roads } });
      } else {
        record({ id: qid(), ok: false, clicked: Math.round(best), at: lngLat, miss: 'none' });
      }
    }
    showResult(session.quiz!.results.at(-1)!, true, true);
  };

  /** 最靠近你點的位置的那個正確路口 */
  const nearestAnswer = (res: QResult) => {
    const c = crossings[res.id];
    if (!c || !res.at) return c;
    let best = Infinity, bc = c;
    for (const o of samePair(c)) { const d = meters(res.at, [o.lon, o.lat]); if (d < best) { best = d; bc = o; } }
    return bc;
  };

  /**
   * 揭曉一題的結果（剛作答、重新整理後、從清單點回來都用這個）。
   * fresh：剛作答，答錯時先停在你點錯的地方，再把鏡頭帶到正確答案。
   */
  const showResult = (res: QResult, animate: boolean, fresh: boolean) => {
    clearMarks();
    if (mode === 'cross') {
      const c = nearestAnswer(res);
      if (!c) return;
      qm.focus([{ id: c.a, kind: res.ok ? 'correct' : 'target' }, { id: c.b, kind: res.ok ? 'correct' : 'target' }]);
      qm.setMarker('answer', [c.lon, c.lat]);
      if (res.at) qm.setMarker('pick', res.at);
      if (!res.ok && res.other) {
        qm.setMarker('wrong', res.other.at);
        qm.setTags([{ lngLat: res.other.at, text: res.other.roads.map((id) => data.byId.get(id)?.name ?? '').join(' × ') }]);
      }
      const around = (pts: [number, number][]) => {
        const pad = 0.006;
        qm.fitBounds([
          Math.min(...pts.map((p) => p[0])) - pad, Math.min(...pts.map((p) => p[1])) - pad,
          Math.max(...pts.map((p) => p[0])) + pad, Math.max(...pts.map((p) => p[1])) + pad,
        ], { animate, maxZoom: 16 });
      };
      if (res.ok || !fresh) around([[c.lon, c.lat], ...(res.at ? [res.at] : [])]);
      else later(() => around([[c.lon, c.lat]]), animate);
      return;
    }
    const r = data.byId.get(res.id)!;
    if (mode === 'guess') {
      const typed = res.ok ? [] : res.typed ?? [];
      qm.focus([{ id: r.id, kind: res.ok ? 'correct' : 'target' }, ...typed.map((id) => ({ id, kind: 'wrong' as const }))]);
      qm.setTags(typed.flatMap((id) => { const p = qm.roadMidpoint(id); return p ? [{ lngLat: p, text: data.byId.get(id)!.name }] : []; }));
      if (typed.length) qm.fitRoads([r.id, ...typed], { animate, context: 0.12 });
      else if (!fresh) qm.fitRoads([r.id], { animate, context: 0.3, maxZoom: 15.5 });
      return;
    }
    // 看名找路
    if (res.ok) {
      qm.focus([{ id: res.clicked ?? r.id, kind: 'correct' }]);
      if (!fresh) qm.fitRoads([r.id], { animate, context: 0.12 });
      return;
    }
    const items: { id: number; kind: 'correct' | 'wrong' }[] = [{ id: r.id, kind: 'correct' }];
    if (res.clicked != null) {
      items.push({ id: res.clicked, kind: 'wrong' });
      const at = res.at ?? qm.roadMidpoint(res.clicked);
      if (at) qm.setTags([{ lngLat: at, text: data.byId.get(res.clicked)?.name ?? '' }]);
    }
    qm.focus(items);
    if (fresh && res.clicked != null) later(() => qm.fitRoads([r.id], { animate, context: 0.12 }), animate);
    else qm.fitRoads(items.map((i) => i.id), { animate, context: 0.12 });
  };

  const showQuestion = (restoring = false) => {
    const q = session.quiz!;
    clearMarks();
    renderQbar();
    renderQuiz();
    if (q.ended) return;
    if (!restoring) { input.value = ''; feedback.reset(); }
    if (q.revealed) showResult(q.results.at(-1)!, false, false);
    else if (mode === 'guess') {
      const r = current();
      if (!r) return;
      qm.focus([{ id: r.id, kind: 'target' }]);
      // 留大片四周，看得到附近的大路當參考
      qm.fitRoads([r.id], { context: 0.3, maxZoom: 15.5 });
    } else { qm.focus([]); qm.fitAll(false); }
    if (restoring && q.revealed) revealFeedback(q.results.at(-1)!);
    else if (pointing && !q.revealed) feedback.text([mode === 'cross' ? '在地圖上點出路口' : '在地圖上點出這條路'], 'hint');
    refocus();
  };

  const red = (t: string, big = false) => h('div', { class: `fb-red${big ? ' fb-big' : ''}` }, t);
  const revealFeedback = (res: QResult) => {
    if (mode === 'cross') {
      const name = crossName(crossings[res.id]);
      if (res.ok) feedback.text([h('b', {}, '答對。'), `${name}，差 ${res.clicked ?? 0} 公尺`], 'info');
      else if (res.skipped) feedback.text(['跳過。', h('b', {}, name), ' 在綠點這裡'], 'bad');
      else if (res.other) {
        const there = res.other.roads.map((id) => data.byId.get(id)?.name ?? '').join(' × ');
        feedback.text([h('div', {}, '你點的是 ', h('b', { class: 'fb-red' }, there), '。'), h('div', {}, h('b', {}, name), ' 在綠點這裡')], 'bad');
      } else feedback.text([red('在點三小', true), h('div', {}, h('b', {}, name), ' 在綠點這裡')], 'bad');
      return;
    }
    const r = data.byId.get(res.id)!;
    if (res.ok) { feedback.sign(r.name, r.en, res.hints ? `看了 ${res.hints} 層提示，得 ${fmtScore(points(res))} 分` : undefined); return; }
    if (mode === 'guess') {
      if (res.skipped) feedback.text(['跳過。答案是 ', h('b', {}, r.name)], 'bad');
      else if (res.miss === 'none') feedback.text([red('供三小', true), h('div', {}, '答案是 ', h('b', {}, r.name))], 'bad');
      else if (res.miss === 'outside') feedback.text([red('這條路不在你選的範圍'), h('div', {}, '答案是 ', h('b', {}, r.name))], 'bad');
      else if (res.typed?.length) {
        feedback.text([h('div', {}, '不對。紅色的是 ', h('b', { class: 'fb-red' }, data.byId.get(res.typed[0])?.name ?? res.given ?? ''), '。'),
          h('div', {}, '答案是 ', h('b', {}, r.name))], 'bad');
      } else feedback.text(['不對。答案是 ', h('b', {}, r.name)], 'bad');
    } else if (res.skipped) {
      feedback.text(['跳過。', h('b', {}, r.name), ' 在這裡'], 'bad');
    } else {
      feedback.text([h('div', {}, '你點到的是 ', h('b', { class: 'fb-red' }, data.byId.get(res.clicked ?? -1)?.name ?? ''), '。'),
        h('div', {}, h('b', {}, r.name), ' 在綠色這裡')], 'bad');
    }
  };

  const record = (res: QResult) => {
    const q = session.quiz!;
    if (mode === 'guess' && q.hint) res.hints = q.hint;
    q.results.push(res);
    q.revealed = true;
    revealFeedback(res);
    renderQbar();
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
    const res: QResult = { id: r.id, ok, given: raw.trim() };
    if (!ok) {
      // 答錯分三種：範圍內看得到（紅色標出來）、有這條路但不在範圍、雙北根本沒有這條路
      const same = data.roads.filter((x) => x.key === key);
      const visible = same.filter((x) => data.roadFeatures.has(x.id)).map((x) => x.id);
      if (visible.length) res.typed = visible;
      else res.miss = same.length ? 'outside' : 'none';
    }
    record(res);
    if (ok) { qm.focus([{ id: r.id, kind: 'correct' }]); qm.flash([r.id]); }
    else showResult(res, true, true);
  };

  const skip = () => {
    if (!quizLike) return;
    const q = session.quiz!;
    if (q.ended) return;
    if (q.revealed) { next(); return; }
    if (mode === 'cross') {
      record({ id: qid(), ok: false, skipped: true, clicked: 0 });
      showResult(session.quiz!.results.at(-1)!, true, false);
      return;
    }
    const r = current()!;
    record({ id: r.id, ok: false, skipped: true });
    if (mode === 'locate') {
      qm.focus([{ id: r.id, kind: 'correct' }]);
      qm.fitRoads([r.id], { animate: true, context: 0.12 });
    }
  };

  const next = (skipIfUnanswered = false) => {
    if (!quizLike) return;
    const q = session.quiz!;
    if (q.ended) return;
    if (!q.revealed) {
      if (!skipIfUnanswered) return;
      skip();
    }
    q.idx++;
    q.revealed = false;
    q.hint = 0;
    if (q.idx >= q.queue.length) { endQuiz(); return; }
    persist();
    showQuestion();
  };

  const endQuiz = () => {
    const q = session.quiz!;
    if (q.ended) return;
    q.ended = true;
    q.revealed = false;
    clearMarks();
    const ok = q.results.filter((r) => r.ok).length;
    store.pushHistory({
      mode, districts: session.districts.length,
      label: session.daily ? `今日 10 題 ${session.daily}` : districtSummary(session.districts, data.districts.length),
      correct: ok, total: q.queue.length, at: Date.now(), ms: Math.round(session.elapsedMs), tier,
    });
    if (session.daily) store.saveDaily(session.daily, { score: ok, total: q.queue.length, at: Date.now(), mode });
    store.clearSession();
    qm.focus([]);
    // 結束時：對的標綠色，錯的標橘紅虛線
    const roadsOf = (r: QResult) => (mode === 'cross' ? [crossings[r.id]?.a, crossings[r.id]?.b].filter((v): v is number => v !== undefined) : [r.id]);
    qm.setState(q.results.filter((r) => r.ok).flatMap(roadsOf), 'answered');
    qm.setState(q.results.filter((r) => !r.ok).flatMap(roadsOf), 'missed');
    qm.fitAll(true);
    qm.showLabels();
    feedback.reset();
    renderQbar();
    buildQuizSide();
    showEndRow();
    if (!isWide()) openSide(true);
  };

  if (pointing) qm.map.getCanvas().style.cursor = 'crosshair';

  // ---- 分享成績 ---------------------------------------------------------------
  const share = () => {
    const area = session.daily ? '台北市 12 區' : districtSummary(session.districts, data.districts.length);
    if (mode === 'free') {
      const total = pool.length;
      void openShare({
        mode: MODE_LABEL[mode], tier: TIER_LABEL[tier], area,
        score: `${answered.size} / ${total}`, sub: `答出 ${fmtPct(answered.size, total)}・用時 ${fmtClock(session.elapsedMs)}`,
        date: new Date(),
      });
      return;
    }
    const q = session.quiz!;
    const ok = q.results.filter((r) => r.ok).length;
    const sc = scoreOf();
    void openShare({
      mode: MODE_LABEL[mode], tier: TIER_LABEL[tier], area,
      score: mode === 'guess' && sc !== ok ? `${fmtScore(sc)} / ${q.queue.length}` : `${ok} / ${q.queue.length}`,
      sub: `正確率 ${fmtPct(ok, q.queue.length)}・用時 ${fmtClock(session.elapsedMs)}`,
      badge: session.daily ? `今日 10 題・${session.daily}` : undefined,
      date: new Date(),
    });
  };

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
    } else if (mode === 'cross') {
      const res = session.quiz!.results.find((x) => crossings[x.id]?.a === r.id || crossings[x.id]?.b === r.id);
      status = !res ? '這局沒考這條' : res.ok ? '路口答對' : '路口答錯';
      cls = !res ? '' : res.ok ? 'card-ok' : 'card-miss';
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
      const roadsOf = (r: QResult) => (mode === 'cross' ? [crossings[r.id]?.a, crossings[r.id]?.b].filter((v): v is number => v !== undefined) : [r.id]);
      qm.setState(q.results.filter((r) => r.ok).flatMap(roadsOf), 'answered');
      qm.setState(q.results.filter((r) => !r.ok).flatMap(roadsOf), 'missed');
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
