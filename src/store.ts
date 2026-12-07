// 進度存在 localStorage：重新整理不會不見
import type { Tier } from './data';

export type Mode = 'free' | 'guess' | 'locate';

export const MODE_LABEL: Record<Mode, string> = {
  free: '自由輸入',
  guess: '看路猜名',
  locate: '看名找路',
};

export interface QResult {
  id: number;
  ok: boolean;
  skipped?: boolean;
  /** 模式 2：玩家打的字 */
  given?: string;
  /** 模式 3：玩家點到的路 id（null = 點到空地） */
  clicked?: number | null;
}

export interface FreeState {
  answered: number[];
  /** 答對順序（路的 id，最新的在前面），用來列出已答清單 */
  log: number[];
  timeLimitMin: number;
  ended: null | 'gaveup' | 'timeup' | 'done';
}

export interface QuizState {
  count: number | 'all';
  queue: number[];
  idx: number;
  results: QResult[];
  /** 目前這題是否已經揭曉答案 */
  revealed: boolean;
  ended: boolean;
}

export interface Session {
  dataVersion: string;
  mode: Mode;
  districts: string[];
  /** 難度（舊存檔沒有這欄 → 困難） */
  tier?: Tier;
  startedAt: number;
  elapsedMs: number;
  free?: FreeState;
  quiz?: QuizState;
}

export interface HistoryEntry {
  mode: Mode;
  districts: number;
  label: string;
  correct: number;
  total: number;
  at: number;
  ms: number;
}

const K_SESSION = 'trq:v1:session';
const K_HISTORY = 'trq:v1:history';
const K_PREFS = 'trq:v1:prefs';

function read<T>(k: string): T | null {
  try {
    const s = localStorage.getItem(k);
    return s ? (JSON.parse(s) as T) : null;
  } catch {
    return null;
  }
}
function write(k: string, v: unknown) {
  try {
    localStorage.setItem(k, JSON.stringify(v));
  } catch {
    /* 空間滿或隱私模式：略過 */
  }
}

export interface Prefs {
  mode?: Mode; districts?: string[]; timeLimitMin?: number; count?: number | 'all'; tier?: Tier;
  /** 自由輸入答對後自動飛過去（預設開） */
  autoFly?: boolean;
}

export const store = {
  loadSession: (): Session | null => read<Session>(K_SESSION),
  saveSession: (s: Session) => write(K_SESSION, s),
  clearSession: () => localStorage.removeItem(K_SESSION),
  history: (): HistoryEntry[] => read<HistoryEntry[]>(K_HISTORY) ?? [],
  pushHistory(e: HistoryEntry) {
    const h = read<HistoryEntry[]>(K_HISTORY) ?? [];
    h.unshift(e);
    write(K_HISTORY, h.slice(0, 50));
  },
  prefs: (): Prefs => read<Prefs>(K_PREFS) ?? {},
  savePrefs(p: Prefs) {
    write(K_PREFS, { ...(read<Prefs>(K_PREFS) ?? {}), ...p });
  },
  clearAll() {
    for (const k of [K_SESSION, K_HISTORY, K_PREFS]) localStorage.removeItem(k);
  },
};
