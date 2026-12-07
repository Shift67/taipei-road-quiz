import '@fontsource/noto-sans-tc/700.css';
import '@fontsource/noto-sans-tc/900.css';
import '@fontsource/jetbrains-mono/500.css';
import './style.css';
import { loadData, type GameData } from './data';
import { newSession, startGame } from './game';
import { showStart, type StartConfig } from './start';
import type { Session } from './store';
import { h, clear } from './ui';
import { initViewport } from './viewport';

const app = document.getElementById('app')!;
initViewport();

let teardown: (() => void) | null = null;

function goStart(data: GameData, mode?: Session['mode']) {
  teardown?.();
  teardown = null;
  document.body.classList.remove('in-game');
  showStart(app, data, {
    onStart: (cfg) => play(data, newSession(data, cfg)),
    onResume: (s) => play(data, s),
  }, mode);
}

function play(data: GameData, session: Session) {
  teardown?.();
  document.body.classList.add('in-game');
  teardown = startGame(app, data, session, {
    onExit: () => goStart(data),
    onRestart: (cfg: StartConfig) => play(data, newSession(data, cfg)),
  });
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
