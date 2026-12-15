import type { TouSlot } from "./planner.ts";

export interface State {
  /** У пробному режимі — остання запропонована таблиця, а не та, що в інверторі. */
  table: TouSlot[] | null;
  scheduleKey: string | null;
  /** Ключ сповіщення -> коли надіслано, щоб не повторювати. */
  alerts: Record<string, number>;
  loadProfile: { date: string; kw: number[] } | null;
  lastError: { message: string; at: number } | null;
}

export const emptyState = (): State => ({
  table: null,
  scheduleKey: null,
  alerts: {},
  loadProfile: null,
  lastError: null,
});

export interface Store {
  load(): Promise<State>;
  save(state: State): Promise<void>;
}

const KEY = "deye-twilight:state";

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
  };
}

export function fileStore(path: string): Store {
  return {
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
