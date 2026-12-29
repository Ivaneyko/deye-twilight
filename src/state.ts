import type { Calibration } from "./calibration.ts";
import type { InverterSettings } from "./deye.ts";
import type { TouSlot } from "./planner.ts";

export interface State {
  /** Остання таблиця, яку автоматика записала (або запропонувала в пробному режимі). */
  table: TouSlot[] | null;
  /** Таблиця, що стояла до автоматики: її повертає /stop. */
  manualTable: TouSlot[] | null;
  /** Час кожного запису в інвертор за останні 31 день. */
  writes: number[];
  /** Журнал рішень автоматики для дашборду (останні 40). */
  log: LogEntry[];
  scheduleKey: string | null;
  /** Ключ сповіщення -> коли надіслано, щоб не повторювати. */
  alerts: Record<string, number>;
  /** Останні прочитані налаштування інвертора, щоб бот і дашборд не смикали інвертор. */
  settings: { at: number; value: InverterSettings } | null;
  /** Калібрування за власною історією (раз на добу). */
  calibration: Calibration | null;
  lastError: { message: string; at: number } | null;
  /** Останній точний запуск (QStash); поки вони йдуть, запасний розклад Vercel пропускає свої. */
  preciseRunAt: number | null;
}

export interface LogEntry {
  at: number;
  kind: "write" | "fail" | "retry";
  text: string;
}

export const LOG_LIMIT = 40;

export const emptyState = (): State => ({
  table: null,
  manualTable: null,
  writes: [],
  log: [],
  scheduleKey: null,
  alerts: {},
  calibration: null,
  settings: null,
  lastError: null,
  preciseRunAt: null,
});

export interface Store {
  load(): Promise<State>;
  save(state: State): Promise<void>;
  /**
   * Пауза зберігається окремо від стану: бот і запуск за розкладом можуть
   * працювати одночасно, і запис стану одним не має затерти /stop від іншого.
   */
  isPaused(): Promise<boolean>;
  setPaused(paused: boolean): Promise<void>;
  /** До якого моменту власник попросив зарядити батарею до 100% (/full); окремо від стану з тієї ж причини. */
  fullUntil(): Promise<number | null>;
  setFullUntil(until: number | null): Promise<void>;
  /** true — уперше за добу (щоб не повідомляти про той самий чат щоразу). */
  firstSeenToday(key: string): Promise<boolean>;
}

const KEY = "deye-twilight:state";
const PAUSED_KEY = "deye-twilight:paused";
const FULL_KEY = "deye-twilight:full-until";

/** Upstash Redis через REST: на Vercel файлову систему між запусками не зберегти. */
export function redisStore(url: string, token: string): Store {
  const call = async (command: unknown[]) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(command),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Redis: HTTP ${res.status}`);
    return ((await res.json()) as { result: unknown }).result;
  };
  return {
    async load() {
      const raw = await call(["GET", KEY]);
      return typeof raw === "string" ? { ...emptyState(), ...JSON.parse(raw) } : emptyState();
    },
    async save(state) {
      await call(["SET", KEY, JSON.stringify(state)]);
    },
    async isPaused() {
      return (await call(["GET", PAUSED_KEY])) === "1";
    },
    async setPaused(paused) {
      await call(paused ? ["SET", PAUSED_KEY, "1"] : ["DEL", PAUSED_KEY]);
    },
    async fullUntil() {
      const raw = await call(["GET", FULL_KEY]);
      return raw == null ? null : Number(raw);
    },
    async setFullUntil(until) {
      await call(until === null ? ["DEL", FULL_KEY] : ["SET", FULL_KEY, String(until)]);
    },
    async firstSeenToday(key) {
      return (await call(["SET", `deye-twilight:seen:${key}`, "1", "NX", "EX", 86400])) === "OK";
    },
  };
}

export function fileStore(path: string): Store {
  const pausedFile = Bun.file(`${path}.paused`);
  const fullFile = Bun.file(`${path}.full`);
  const seen = new Set<string>();
  return {
    fullUntil: async () => ((await fullFile.exists()) ? Number(await fullFile.text()) : null),
    async setFullUntil(until) {
      if (until !== null) await Bun.write(fullFile, String(until));
      else if (await fullFile.exists()) await fullFile.delete();
    },
    firstSeenToday: async (key) => !seen.has(key) && Boolean(seen.add(key)),
    isPaused: () => pausedFile.exists(),
    async setPaused(paused) {
      if (paused) await Bun.write(pausedFile, "1");
      else if (await pausedFile.exists()) await pausedFile.delete();
    },
    async load() {
      const file = Bun.file(path);
      return (await file.exists()) ? { ...emptyState(), ...(await file.json()) } : emptyState();
    },
    async save(state) {
      await Bun.write(path, JSON.stringify(state, null, 2));
    },
  };
}

export function defaultStore(): Store {
  const url = process.env.KV_REST_API_URL ?? process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.KV_REST_API_TOKEN ?? process.env.UPSTASH_REDIS_REST_TOKEN;
  if (url && token) return redisStore(url, token);
  if (process.env.VERCEL) throw new Error("Не підключено Upstash Redis: стан ніде зберігати");
  return fileStore(".state.json");
}
