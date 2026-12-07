import '@fontsource/noto-sans-tc/700.css';
import '@fontsource/noto-sans-tc/900.css';
import '@fontsource/jetbrains-mono/500.css';
import './style.css';
import { loadCrossings, loadData, loadRoads, type GameData } from './data';
import { newSession, startGame } from './game';
import { showStart, type StartConfig } from './start';
import type { Session } from './store';
import { h, clear } from './ui';
import { initViewport } from './viewport';

const app = document.getElementById('app')!;
initViewport();

let teardown: (() => void) | null = null;

function goStart(data: GameData) {
  teardown?.();
  teardown = null;
  document.body.classList.remove('in-game');
  showStart(app, data, {
    onStart: (cfg) => { void startNew(data, cfg); },
    onResume: (s) => { void play(data, s).catch(loadFailed); },
  });
}

async function startNew(data: GameData, cfg: StartConfig) {
  try {
    await play(data, await newSession(data, cfg));
  } catch (err) {
    loadFailed(err);
  }
}

function loadFailed(err: unknown) {
  console.error(err);
  alert('題目資料載入失敗，請檢查網路後再試一次。');
}

async function play(data: GameData, session: Session) {
  // 只載選中的區的道路；交叉路口另外要路口資料
  const [crossings] = await Promise.all([
    session.mode === 'cross' ? loadCrossings() : Promise.resolve([]),
    loadRoads(data, session.districts),
  ]);
  teardown?.();
  document.body.classList.add('in-game');
  window.scrollTo(0, 0);
  teardown = startGame(app, data, session, {
    onExit: () => goStart(data),
    onRestart: (cfg: StartConfig) => { void startNew(data, cfg); },
  }, crossings);
}

async function boot() {
  clear(app);
  app.append(h('div', { class: 'boot' }, '載入路網資料'));
  try {
    const data = await loadData();
    goStart(data);
  } catch (err) {
    console.error(err);
    clear(app);
    app.append(h('div', { class: 'boot' },
      h('p', {}, '資料載入失敗。'),
      h('p', { class: 'note' }, String((err as Error).message)),
      h('button', { class: 'btn btn-primary', onclick: () => boot() }, '重試'),
    ));
  }
}

boot();

// 離線玩：只在正式版註冊（開發時不要快取）
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => { navigator.serviceWorker.register('./sw.js').catch(() => { /* 不支援就算了 */ }); });
}
