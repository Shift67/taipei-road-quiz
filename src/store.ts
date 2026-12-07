// 進度存在 localStorage：重新整理不會不見
import type { Tier } from './data';

export type Mode = 'locate' | 'guess' | 'cross' | 'free';

export const MODE_LABEL: Record<Mode, string> = {
  locate: '看名找路',
  guess: '看路猜名',
  cross: '交叉路口',
  free: '自由輸入',
};

export interface QResult {
  /** 看路猜名、看名找路：路的 id；交叉路口：crossings 的索引 */
  id: number;
  ok: boolean;
  skipped?: boolean;
  /** 看路猜名：玩家打的字 */
  given?: string;
  /** 看名找路：玩家點到的路 id（null = 點到空地）；交叉路口：點的位置離路口幾公尺 */
  clicked?: number | null;
  /** 看路猜名：用了幾層提示 */
  hints?: number;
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
  /** 看路猜名：這題已經看了幾層提示 */
  hint?: number;
}

export interface Session {
  dataVersion: string;
  mode: Mode;
  districts: string[];
  /** 難度（舊存檔沒有這欄 → 困難） */
  tier?: Tier;
  /** 每日挑戰的日期（YYYY-MM-DD） */
  daily?: string;
  /** 錯題本練習 */
  practice?: boolean;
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
  tier?: Tier;
}

/** 錯題本：用路名＋所在區記（路的 id 會隨題庫更新改變） */
export interface Mistake { k: string; d: string; at: number }

export interface DailyRecord { score: number; total: number; at: number; mode: Mode }

const K_SESSION = 'trq:v1:session';
const K_HISTORY = 'trq:v1:history';
const K_PREFS = 'trq:v1:prefs';
const K_MASTERY = 'trq:v1:mastery';
const K_DAILY = 'trq:v1:daily';
const K_MISTAKES = 'trq:v1:mistakes';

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

  /** 自由輸入各區熟練度（答出的比例，每個難度各記最好的一次） */
  mastery: (tier: Tier): Record<string, number> => (read<Record<string, Record<string, number>>>(K_MASTERY) ?? {})[tier] ?? {},
  saveMastery(tier: Tier, byDistrict: Record<string, number>) {
    const all = read<Record<string, Record<string, number>>>(K_MASTERY) ?? {};
    const cur = all[tier] ?? {};
    for (const [d, v] of Object.entries(byDistrict)) cur[d] = Math.max(cur[d] ?? 0, v);
    all[tier] = cur;
    write(K_MASTERY, all);
  },

  daily: (date: string): DailyRecord | null => (read<Record<string, DailyRecord>>(K_DAILY) ?? {})[date] ?? null,
  saveDaily(date: string, rec: DailyRecord) {
    const all = read<Record<string, DailyRecord>>(K_DAILY) ?? {};
    all[date] = rec;
    // 只留最近 60 天
    const keys = Object.keys(all).sort().slice(-60);
    write(K_DAILY, Object.fromEntries(keys.map((k) => [k, all[k]])));
  },

  mistakes: (): Mistake[] => read<Mistake[]>(K_MISTAKES) ?? [],
  addMistake(k: string, d: string) {
    const list = (read<Mistake[]>(K_MISTAKES) ?? []).filter((m) => !(m.k === k && m.d === d));
    list.unshift({ k, d, at: Date.now() });
    write(K_MISTAKES, list.slice(0, 300));
  },
  removeMistake(k: string, ds: string[]) {
    write(K_MISTAKES, (read<Mistake[]>(K_MISTAKES) ?? []).filter((m) => !(m.k === k && ds.includes(m.d))));
  },

  clearAll() {
    for (const k of [K_SESSION, K_HISTORY, K_PREFS, K_MASTERY, K_DAILY, K_MISTAKES]) localStorage.removeItem(k);
  },
};
