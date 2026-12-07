import { buildPool, districtBounds, type GameData, type RoadEntry, segLabel } from './data';
import { QuizMap } from './map';
import { Matcher } from './match';
import { buildSign } from './sign';
import { MODE_LABEL, store, type Mode, type QResult, type Session } from './store';
import { districtSummary, type StartConfig } from './start';
import { clear, fmtClock, fmtInt, fmtPct, h, isCoarse, isWide, keepFocus, shuffle } from './ui';
import { onViewportChange } from './viewport';

export interface GameHandlers {
  /** 回開始畫面 */
  onExit: () => void;
  /** 同樣設定再玩一次 */
  onRestart: (cfg: StartConfig) => void;
}

export function newSession(data: GameData, cfg: StartConfig): Session {
  const s: Session = {
    dataVersion: data.version,
    mode: cfg.mode,
    districts: cfg.districts,
    startedAt: Date.now(),
    elapsedMs: 0,
  };
  const pool = buildPool(data, cfg.districts);
  if (cfg.mode === 'free') {
    s.free = { answered: [], log: [], timeLimitMin: cfg.timeLimitMin, ended: null };
  } else {
    // 同名的路（不同地方的同名路）只出一題，任何一條都算對
    const byKey = new Map<string, RoadEntry[]>();
    for (const r of pool) byKey.set(r.key, [...(byKey.get(r.key) ?? []), r]);
    // 從同名的幾條裡隨機挑一條，但跳過明顯比較短的殘段（看路猜名時太短會看不出來）
    const pick = (list: RoadEntry[]) => {
      const max = Math.max(...list.map((r) => r.len));
      const ok = list.filter((r) => r.len >= max * 0.25);
      return ok[Math.floor(Math.random() * ok.length)].id;
    };
    const picks = shuffle([...byKey.values()]).map(pick);
    const n = cfg.count === 'all' ? picks.length : Math.min(cfg.count, picks.length);
    s.quiz = { count: cfg.count, queue: picks.slice(0, n), idx: 0, results: [], revealed: false, ended: false };
  }
  return s;
}

export function configOf(s: Session): StartConfig {
  return {
    mode: s.mode,
    districts: s.districts,
    timeLimitMin: s.free?.timeLimitMin ?? 0,
    count: s.quiz?.count ?? 20,
  };
}

// ---------------------------------------------------------------------------
// 回饋：答對時在輸入框旁邊閃一下路名牌；其他情況只有一行字

class Feedback {
  el = h('div', { class: 'feedback', 'aria-live': 'polite' });
  private timer = 0;

  sign(name: string, en?: string) {
    this.reset();
    const s = buildSign(name, en);
    s.classList.add('sign-pop');
    this.el.append(s);
    this.timer = window.setTimeout(() => {
      s.classList.add('sign-out');
      this.timer = window.setTimeout(() => this.reset(), 260);
    }, 1500);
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
  const pool = buildPool(data, session.districts);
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
  const topbar = h('div', { class: 'topbar' }, tbProgress, tbTimer, menuBtn);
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
  [submitBtn, skipBtn, nextBtn, fitBtn, menuBtn].forEach(keepFocus);
  const endRow = h('div', { class: 'input-row end-row', hidden: true },
    h('button', { class: 'btn btn-primary', type: 'button', onclick: () => handlers.onRestart(configOf(session)) }, '再玩一次'),
    h('button', { class: 'btn', type: 'button', onclick: () => handlers.onExit() }, '回開始畫面'),
  );
  const showEndRow = () => { form.hidden = true; endRow.hidden = false; };
  const dock = h('div', { class: 'dock' }, feedback.el, form, endRow);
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
    if (e.key === 'Escape') {
      e.preventDefault();
      if (game.classList.contains('side-open') && !isWide()) { openSide(false); return; }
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
        qm.focus([{ id: r.id, kind }]);
        qm.fitRoads([r.id], { animate: true, context: 0.12 });
        if (!isWide()) openSide(false);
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
    const shown = new Set<string>();
    for (const key of st.log) {
      if (shown.has(key)) continue;
      shown.add(key);
      const rs = matcher.roadsWithKey(key);
      if (!rs.length) continue;
      const li = h('li', {}, roadButton(rs[0], rs.length > 1 ? `${rs.length} 處` : undefined, 'correct'));
      li.firstElementChild!.addEventListener('click', () => qm.focus(rs.map((r) => ({ id: r.id, kind: 'correct' as const }))));
      freeSide.recent.append(li);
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
      let armed = false;
      const give = h('button', {
        class: 'btn',
        onclick: () => {
          if (!armed) { armed = true; give.textContent = '確定放棄？再按一次'; give.classList.add('btn-armed'); return; }
          endFree('gaveup');
        },
      }, '放棄，看答案');
      keepFocus(give);
      const leave = h('button', { class: 'btn btn-quiet', onclick: () => { persist(); handlers.onExit(); } }, '離開（進度會保留）');
      freeSide.actions.append(give, leave);
    }
  };

  const buildFreeSide = () => {
    clear(sideBody);
    const st = session.free!;
    const head = h('section', { class: 'side-sec' },
      h('div', { class: 'side-label' }, '已答', st.timeLimitMin ? h('span', { class: 'side-timer' }, '剩下 ', sideTimer) : h('span', { class: 'side-timer' }, sideTimer)),
      freeSide.big, freeSide.pct, freeSide.bar,
    );
    const dist = h('details', { class: 'side-sec', open: session.districts.length <= 6 },
      h('summary', { class: 'side-label' }, `各區（${session.districts.length}）`), freeSide.districts);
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
    const title = st.ended === 'done' ? '全部答完了' : st.ended === 'timeup' ? '時間到' : '已放棄';
    const sec = h('section', { class: 'side-sec result-sec' },
      h('div', { class: 'result-title' }, title),
      h('div', { class: 'result-line' }, '沒答到 ', h('span', { class: 'mono' }, fmtInt(missed.length)), ' 條，地圖上深色的線就是。點清單可以飛過去看。'),
    );
    // 依區分組，每組可展開
    for (const d of session.districts) {
      const list = missed.filter((r) => r.districts.includes(d));
      if (!list.length) continue;
      const ul = h('ul', { class: 'mlist' });
      const det = h('details', { class: 'mgroup' }, h('summary', {}, d, h('span', { class: 'mono' }, ` ${list.length}`)), ul);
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
    const missed = poolIds.filter((id) => !answered.has(id));
    qm.setState(missed, 'missed');
    input.disabled = true;
    submitBtn.disabled = true;
    feedback.text([why === 'done' ? '全部答完了。' : why === 'timeup' ? '時間到。' : '已放棄。', `答出 ${fmtInt(answered.size)} / ${fmtInt(pool.length)}`], 'info');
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

  const submitFree = () => {
    const st = session.free!;
    if (st.ended) return;
    const raw = input.value;
    const res = matcher.lookup(raw);
    switch (res.kind) {
      case 'empty':
        return;
      case 'match': {
        const fresh = res.roads.filter((r) => !answered.has(r.id));
        const r0 = res.roads[0];
        input.value = '';
        if (!fresh.length) {
          feedback.text([`${r0.name} 答過了`], 'info', 2200);
          qm.flash(res.roads.map((r) => r.id));
          return;
        }
        fresh.forEach((r) => answered.add(r.id));
        st.answered = [...answered];
        st.log.unshift(res.key);
        qm.setState(fresh.map((r) => r.id), 'answered');
        qm.flash(fresh.map((r) => r.id));
        feedback.sign(r0.name, res.roads.find((r) => r.en)?.en);
        renderFree();
        persist();
        if (answered.size === pool.length) endFree('done');
        return;
      }
      case 'base': {
        const done = res.segs.filter((s) => s.roads.every((r) => answered.has(r.id)));
        const todo = res.segs.filter((s) => !done.includes(s));
        const parts: (string | Node)[] = [];
        if (res.askedSeg !== null) parts.push(`${res.base}沒有${segLabel(res.askedSeg)}。`);
        parts.push(`${res.base}共 `, h('b', { class: 'mono' }, String(res.segs.length)), ' 段，已答 ', h('b', { class: 'mono' }, String(done.length)), ' 段');
        if (todo.length) parts.push(h('span', { class: 'fb-sub' }, `還沒答：${todo.map((s) => segLabel(s.seg)).join('、')}`));
        feedback.text(parts, 'hint');
        // 保留輸入，方便直接補上「二段」
        if (res.askedSeg !== null) input.select();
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
      if (dup) qbar.append(h('div', { class: 'qbar-hint' }, `（${r.districts.join('、')}的這一條；同名的其他路也算對）`));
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
    if (key !== r.key) {
      // 只打基底路名：提醒要打段號，不算錯（也不透露對不對）
      const res = matcher.lookup(raw);
      if (res.kind === 'base' && res.askedSeg === null) {
        feedback.text([`${res.base}有分段，要打出是哪一段`], 'hint', 2600);
        return;
      }
    }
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

  function restoreMap() {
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
    if (session.free!.ended) { input.disabled = true; submitBtn.disabled = true; showEndRow(); }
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
