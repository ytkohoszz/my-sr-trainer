import { App } from "obsidian";
import {
  CardDirectionState,
  FsrsCardState,
  GradeOption,
  GradeOptionsSet,
  SrCard,
} from "./types";
import { addDaysToISO, diffDaysBetweenISO, enqueueDiskWrite } from "./parser";

// Стандартные веса FSRS-5 (19 параметров)
const W = {
  w0: 0.40255,
  w1: 1.18385,
  w2: 3.173,
  w3: 15.69105,
  w4: 7.1949,
  w5: 0.5345,
  w6: 1.4604,
  w7: 0.0046,
  w8: 1.54575,
  w9: 0.1192,
  w10: 1.01925,
  w11: 1.9395,
  w12: 0.11,
  w13: 0.29605,
  w14: 2.2698,
  w15: 0.2315,
  w16: 2.9898,
  w17: 0.51655,
  w18: 0.6621,
} as const;

const FSRS_DECAY = -0.5;
const FSRS_FACTOR = 19 / 81;
const STORE_PATH = "_system/sr-fsrs.json";

interface FsrsStoreFile {
  version: number;
  cards: Record<string, FsrsCardState>;
}

function clamp(val: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, val));
}

function round2(val: number): number {
  return Math.round(val * 100) / 100;
}

export function normalizeCardKeyPart(raw: string): string {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .slice(0, 120);
}

export function makeFsrsCardKey(
  deckPath: string,
  question: string,
  dirIndex: number
): string {
  return `${deckPath}::${normalizeCardKeyPart(question)}::${dirIndex}`;
}

export function fsrsDifficultyToEase(d: number): number {
  return Math.round(clamp(250 - (d - 5) * 28, 130, 320));
}

export function easeToFsrsDifficulty(ease: number): number {
  const safeEase = Number.isFinite(ease) && ease >= 130 ? ease : 250;
  return round2(clamp(5 + (250 - safeEase) / 28, 1, 10));
}

export function initDifficulty(grade: 1 | 2 | 3 | 4): number {
  return clamp(W.w4 - Math.exp(W.w5 * (grade - 1)) + 1, 1, 10);
}

function nextDifficulty(d: number, grade: 1 | 2 | 3 | 4): number {
  const d0Easy = initDifficulty(4);
  const delta = -W.w6 * (grade - 3);
  const damped = d + (delta * (10 - d)) / 9;
  return clamp(W.w7 * d0Easy + (1 - W.w7) * damped, 1, 10);
}

export function computeRetrievability(
  elapsedDays: number,
  stability: number
): number {
  if (elapsedDays <= 0) return 1;
  const s = Math.max(0.1, stability);
  return Math.pow(1 + (FSRS_FACTOR * elapsedDays) / s, FSRS_DECAY);
}

function stabilityToInterval(
  stability: number,
  desiredRetention: number,
  maxIntervalDays: number
): number {
  const r = clamp(desiredRetention, 0.7, 0.98);
  const raw = (stability / FSRS_FACTOR) * (Math.pow(r, 1 / FSRS_DECAY) - 1);
  return clamp(Math.round(raw), 1, maxIntervalDays);
}

function nextRecallStability(
  d: number,
  s: number,
  r: number,
  grade: 2 | 3 | 4
): number {
  const hardPenalty = grade === 2 ? W.w15 : 1;
  const easyBonus = grade === 4 ? W.w16 : 1;
  const factor =
    Math.exp(W.w8) *
    (11 - d) *
    Math.pow(Math.max(0.1, s), -W.w9) *
    (Math.exp(W.w10 * (1 - r)) - 1) *
    hardPenalty *
    easyBonus;
  return Math.max(0.1, s * (factor + 1));
}

function nextForgetStability(d: number, s: number, r: number): number {
  const sf =
    W.w11 *
    Math.pow(d, -W.w12) *
    (Math.pow(Math.max(0.1, s) + 1, W.w13) - 1) *
    Math.exp(W.w14 * (1 - r));
  return clamp(sf, 0.1, Math.max(0.1, s));
}

function computeFuzzDelta(interval: number, seed?: string): number {
  if (interval < 5 || !seed) return 0;
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const norm = ((h >>> 0) % 1000) / 1000;
  const range = Math.max(1, Math.round(interval * 0.05));
  return Math.round((norm * 2 - 1) * range);
}

function formatDays(d: number): string {
  if (d === 1) return "1 дн.";
  if (d >= 365) return (d / 365).toFixed(1).replace(".", ",") + " г.";
  if (d >= 45) return (d / 30).toFixed(1).replace(".", ",") + " мес.";
  return `${d} дн.`;
}

/**
 * Восстанавливает состояние FSRS из старого штампа SM-2 (<!--SR:...-->),
 * если карточка ещё не проходила через FSRS.
 */
export function resolveFsrsState(
  dir: CardDirectionState,
  stored: FsrsCardState | undefined
): FsrsCardState | null {
  if (stored && Number.isFinite(stored.s) && Number.isFinite(stored.d)) {
    return stored;
  }
  if (dir.isNew || !dir.dateStr || dir.dateStr === "2000-01-01") {
    return null;
  }
  if (!dir.interval || dir.interval <= 0) {
    return {
      s: 1,
      d: easeToFsrsDifficulty(dir.ease),
      l: 1,
      r: 1,
      lr: dir.dateStr,
      rl: 1,
    };
  }
  const stability = round2(Math.max(0.5, dir.interval));
  const difficulty = easeToFsrsDifficulty(dir.ease);
  const lastReview =
    dir.dateStr && dir.dateStr !== "2000-01-01"
      ? addDaysToISO(dir.dateStr, -dir.interval)
      : "2000-01-01";
  const reps =
    dir.interval >= 21 ? 4 : dir.interval >= 7 ? 3 : dir.interval >= 2 ? 2 : 1;
  const lapses = dir.ease <= 190 ? 1 : 0;

  return {
    s: stability,
    d: difficulty,
    l: lapses,
    r: reps,
    lr: lastReview,
  };
}

export function isCardHardFsrs(
  card: SrCard,
  store: FsrsStore
): boolean {
  for (const dir of card.directions) {
    const key = makeFsrsCardKey(card.deckPath, card.question, dir.dirIndex);
    const st = resolveFsrsState(dir, store.get(key));
    if (!st) continue;
    if (st.rl === 1 || st.l > 0 || st.d >= 6.5) return true;
  }
  return false;
}

export function computeFsrsGradeOptions(
  dirState: CardDirectionState,
  storedState: FsrsCardState | undefined,
  todayISO: string,
  desiredRetention: number,
  maxIntervalDays: number,
  isRelearningInSession: boolean,
  fuzzSeed?: string
): GradeOptionsSet {
  const maxInt = Math.max(30, Math.round(maxIntervalDays || 1825));
  const ret = clamp(desiredRetention || 0.9, 0.75, 0.97);
  const state = resolveFsrsState(dirState, storedState);
  const isRelearning = isRelearningInSession || state?.rl === 1;

  const applyFuzz = (days: number, suffix: string): number => {
    if (days < 5 || !fuzzSeed) return clamp(days, 1, maxInt);
    return clamp(days + computeFuzzDelta(days, `${fuzzSeed}:${suffix}`), 2, maxInt);
  };

  // 1. Шаг переучивания (после «Снова»): не списываем сложность повторно
  if (isRelearning && state) {
    const baseS = Math.max(0.4, state.s);
    const sHard = round2(Math.max(0.5, baseS * 0.85));
    const sGood = round2(Math.max(1, baseS));
    const sEasy = round2(Math.max(2, baseS * 1.35));

    const hardInt = stabilityToInterval(sHard, ret, maxInt);
    const goodInt = Math.max(hardInt, stabilityToInterval(sGood, ret, maxInt));
    const easyInt = Math.max(
      goodInt + 1,
      stabilityToInterval(sEasy, ret, maxInt)
    );

    const dSame = round2(state.d);
    const dEasy = round2(nextDifficulty(state.d, 4));
    const easeSame = fsrsDifficultyToEase(dSame);
    const easeEasy = fsrsDifficultyToEase(dEasy);

    return {
      again: {
        id: "again",
        key: "1",
        label: "Снова",
        sub: "через 3 мин",
        interval: 0,
        ease: easeSame,
        nextDateISO: todayISO,
        color: "var(--color-red, #d85b57)",
        requeue: true,
        nextFsrsState: { ...state, lr: todayISO, rl: 1 },
      },
      hard: {
        id: "hard",
        key: "2",
        label: "Трудно",
        sub: formatDays(hardInt),
        interval: hardInt,
        ease: easeSame,
        nextDateISO: addDaysToISO(todayISO, hardInt),
        color: "var(--color-orange, #e5a158)",
        requeue: false,
        nextFsrsState: {
          s: sHard,
          d: dSame,
          l: state.l,
          r: state.r + 1,
          lr: todayISO,
        },
      },
      good: {
        id: "good",
        key: "3",
        label: "Хорошо",
        sub: formatDays(goodInt),
        interval: goodInt,
        ease: easeSame,
        nextDateISO: addDaysToISO(todayISO, goodInt),
        color: "var(--color-blue, #599ed6)",
        requeue: false,
        nextFsrsState: {
          s: sGood,
          d: dSame,
          l: state.l,
          r: state.r + 1,
          lr: todayISO,
        },
      },
      easy: {
        id: "easy",
        key: "4",
        label: "Легко",
        sub: formatDays(easyInt),
        interval: easyInt,
        ease: easeEasy,
        nextDateISO: addDaysToISO(todayISO, easyInt),
        color: "var(--color-green, #4aab80)",
        requeue: false,
        nextFsrsState: {
          s: sEasy,
          d: dEasy,
          l: state.l,
          r: state.r + 1,
          lr: todayISO,
        },
      },
    };
  }

  // 2. Новая карточка (первый показ)
  if (!state) {
    const d1 = round2(initDifficulty(1));
    const d2 = round2(initDifficulty(2));
    const d3 = round2(initDifficulty(3));
    const d4 = round2(initDifficulty(4));

    const hardInt = stabilityToInterval(W.w1, ret, maxInt);
    const goodRaw = stabilityToInterval(W.w2, ret, maxInt);
    const goodInt = Math.max(hardInt + (hardInt === 1 ? 1 : 0), goodRaw);
    const easyInt = Math.max(
      goodInt + 1,
      applyFuzz(stabilityToInterval(W.w3, ret, maxInt), "e")
    );

    return {
      again: {
        id: "again",
        key: "1",
        label: "Снова",
        sub: "через 3 мин",
        interval: 0,
        ease: fsrsDifficultyToEase(d1),
        nextDateISO: todayISO,
        color: "var(--color-red, #d85b57)",
        requeue: true,
        nextFsrsState: {
          s: round2(W.w0),
          d: d1,
          l: 0,
          r: 1,
          lr: todayISO,
          rl: 1,
        },
      },
      hard: {
        id: "hard",
        key: "2",
        label: "Трудно",
        sub: formatDays(hardInt),
        interval: hardInt,
        ease: fsrsDifficultyToEase(d2),
        nextDateISO: addDaysToISO(todayISO, hardInt),
        color: "var(--color-orange, #e5a158)",
        requeue: false,
        nextFsrsState: {
          s: round2(W.w1),
          d: d2,
          l: 0,
          r: 1,
          lr: todayISO,
        },
      },
      good: {
        id: "good",
        key: "3",
        label: "Хорошо",
        sub: formatDays(goodInt),
        interval: goodInt,
        ease: fsrsDifficultyToEase(d3),
        nextDateISO: addDaysToISO(todayISO, goodInt),
        color: "var(--color-blue, #599ed6)",
        requeue: false,
        nextFsrsState: {
          s: round2(W.w2),
          d: d3,
          l: 0,
          r: 1,
          lr: todayISO,
        },
      },
      easy: {
        id: "easy",
        key: "4",
        label: "Легко",
        sub: formatDays(easyInt),
        interval: easyInt,
        ease: fsrsDifficultyToEase(d4),
        nextDateISO: addDaysToISO(todayISO, easyInt),
        color: "var(--color-green, #4aab80)",
        requeue: false,
        nextFsrsState: {
          s: round2(W.w3),
          d: d4,
          l: 0,
          r: 1,
          lr: todayISO,
        },
      },
    };
  }

  // 3. Обычное повторение (учитывает досрочные и просроченные показы)
  const elapsed =
    state.lr && state.lr !== "2000-01-01"
      ? Math.max(0, diffDaysBetweenISO(todayISO, state.lr))
      : Math.max(1, Math.round(state.s));
  const retrievability = computeRetrievability(elapsed, state.s);

  const dAgain = round2(nextDifficulty(state.d, 1));
  const dHard = round2(nextDifficulty(state.d, 2));
  const dGood = round2(nextDifficulty(state.d, 3));
  const dEasy = round2(nextDifficulty(state.d, 4));

  // Забывание: стабильность падает пропорционально, а не обнуляется до 1 дня
  const sAgain = round2(
    nextForgetStability(state.d, state.s, Math.min(retrievability, 0.95))
  );

  let sHard: number;
  let sGood: number;
  let sEasy: number;

  if (elapsed === 0) {
    // Повтор в тот же день (например, в режиме книги / краш-теста): без раздувания
    sHard = round2(Math.max(0.5, state.s * 0.9));
    sGood = round2(state.s);
    sEasy = round2(state.s * 1.1);
  } else {
    sHard = round2(nextRecallStability(state.d, state.s, retrievability, 2));
    sGood = round2(nextRecallStability(state.d, state.s, retrievability, 3));
    sEasy = round2(nextRecallStability(state.d, state.s, retrievability, 4));
  }

  let hardInt = applyFuzz(stabilityToInterval(sHard, ret, maxInt), "h");
  let goodInt = applyFuzz(stabilityToInterval(sGood, ret, maxInt), "g");
  let easyInt = applyFuzz(stabilityToInterval(sEasy, ret, maxInt), "e");

  if (elapsed > 0) {
    if (goodInt <= hardInt && hardInt < maxInt && sGood > sHard) {
      goodInt = Math.min(maxInt, hardInt + 1);
    }
    if (easyInt <= goodInt && goodInt < maxInt && sEasy > sGood) {
      easyInt = Math.min(maxInt, goodInt + 1);
    }
  } else {
    hardInt = Math.min(hardInt, goodInt);
    easyInt = Math.max(easyInt, goodInt);
  }

  const againEstDays = stabilityToInterval(sAgain, ret, maxInt);

  return {
    again: {
      id: "again",
      key: "1",
      label: "Снова",
      sub: againEstDays > 1 ? `3 мин · ~${formatDays(againEstDays)}` : "через 3 мин",
      interval: 0,
      ease: fsrsDifficultyToEase(dAgain),
      nextDateISO: todayISO,
      color: "var(--color-red, #d85b57)",
      requeue: true,
      nextFsrsState: {
        s: sAgain,
        d: dAgain,
        l: state.l + 1,
        r: state.r + 1,
        lr: todayISO,
        rl: 1,
      },
    },
    hard: {
      id: "hard",
      key: "2",
      label: "Трудно",
      sub: formatDays(hardInt),
      interval: hardInt,
      ease: fsrsDifficultyToEase(dHard),
      nextDateISO: addDaysToISO(todayISO, hardInt),
      color: "var(--color-orange, #e5a158)",
      requeue: false,
      nextFsrsState: {
        s: sHard,
        d: dHard,
        l: state.l,
        r: state.r + 1,
        lr: todayISO,
      },
    },
    good: {
      id: "good",
      key: "3",
      label: "Хорошо",
      sub: formatDays(goodInt),
      interval: goodInt,
      ease: fsrsDifficultyToEase(dGood),
      nextDateISO: addDaysToISO(todayISO, goodInt),
      color: "var(--color-blue, #599ed6)",
      requeue: false,
      nextFsrsState: {
        s: sGood,
        d: dGood,
        l: state.l,
        r: state.r + 1,
        lr: todayISO,
      },
    },
    easy: {
      id: "easy",
      key: "4",
      label: "Легко",
      sub: formatDays(easyInt),
      interval: easyInt,
      ease: fsrsDifficultyToEase(dEasy),
      nextDateISO: addDaysToISO(todayISO, easyInt),
      color: "var(--color-green, #4aab80)",
      requeue: false,
      nextFsrsState: {
        s: sEasy,
        d: dEasy,
        l: state.l,
        r: state.r + 1,
        lr: todayISO,
      },
    },
  };
}

export class FsrsStore {
  private app: App;
  private cards: Record<string, FsrsCardState> = {};
  private dirty = false;
  private saveTimer: number | null = null;

  constructor(app: App) {
    this.app = app;
  }

  async reload(): Promise<void> {
    if (this.dirty) {
      await this.flush();
    }
    try {
      const adapter = this.app.vault.adapter;
      if (!(await adapter.exists(STORE_PATH))) {
        this.cards = {};
        return;
      }
      const raw = await adapter.read(STORE_PATH);
      const parsed = JSON.parse(raw) as Partial<FsrsStoreFile> | null;
      if (parsed && parsed.cards && typeof parsed.cards === "object") {
        this.cards = { ...parsed.cards };
      } else {
        this.cards = {};
      }
    } catch (err) {
      // Не затираем повреждённый файл молча: сохраняем копию
      this.cards = {};
      try {
        const adapter = this.app.vault.adapter;
        if (await adapter.exists(STORE_PATH)) {
          await adapter.write(STORE_PATH + ".bak", await adapter.read(STORE_PATH));
        }
      } catch {
        // резервная копия не обязательна
      }
      console.error("my-sr-trainer: не удалось прочитать sr-fsrs.json", err);
    }
  }

  get(key: string): FsrsCardState | undefined {
    return this.cards[key];
  }

  set(key: string, state: FsrsCardState): void {
    this.cards[key] = state;
    this.dirty = true;
    this.scheduleSave();
  }

  renameCardKeys(
    deckPath: string,
    oldQuestion: string,
    newQuestion: string,
    dirCount: number
  ): void {
    if (normalizeCardKeyPart(oldQuestion) === normalizeCardKeyPart(newQuestion)) {
      return;
    }
    let changed = false;
    for (let d = 0; d < Math.max(2, dirCount); d++) {
      const oldKey = makeFsrsCardKey(deckPath, oldQuestion, d);
      const newKey = makeFsrsCardKey(deckPath, newQuestion, d);
      const existing = this.cards[oldKey];
      if (existing) {
        this.cards[newKey] = existing;
        delete this.cards[oldKey];
        changed = true;
      }
    }
    if (changed) {
      this.dirty = true;
      this.scheduleSave();
    }
  }

  private scheduleSave(): void {
    if (this.saveTimer !== null) window.clearTimeout(this.saveTimer);
    this.saveTimer = window.setTimeout(() => {
      this.saveTimer = null;
      void this.flush();
    }, 1500);
  }

  async flush(): Promise<void> {
    if (this.saveTimer !== null) {
      window.clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.dirty) return;
    this.dirty = false;

    const payload: FsrsStoreFile = {
      version: 1,
      cards: { ...this.cards },
    };

    await enqueueDiskWrite(async () => {
      try {
        const adapter = this.app.vault.adapter;
        const slashIdx = STORE_PATH.lastIndexOf("/");
        if (slashIdx > 0) {
          const folder = STORE_PATH.slice(0, slashIdx);
          if (!(await adapter.exists(folder))) {
            await this.app.vault.createFolder(folder);
          }
        }
        await adapter.write(STORE_PATH, JSON.stringify(payload));
      } catch (err) {
        this.dirty = true;
        console.error("my-sr-trainer: не удалось сохранить sr-fsrs.json", err);
      }
    });
  }
}