import { expect, test } from "bun:test";
import { handleCommand } from "../src/bot.ts";
import type { Snapshot } from "../src/engine.ts";
import { emptyState, type Store } from "../src/state.ts";
import { kyivToEpoch } from "../src/time.ts";
import { tick } from "../src/tick.ts";

function memoryStore(): Store {
  let state = emptyState();
  let paused = false;
  return {
    load: async () => structuredClone(state),
    save: async (s) => void (state = structuredClone(s)),
    isPaused: async () => paused,
    setPaused: async (p) => void (paused = p),
    firstSeenToday: async () => true,
  };
}

const now = kyivToEpoch("2026-12-15", 10 * 60);
const outage = { start: kyivToEpoch("2026-12-15", 12 * 60 + 30), end: kyivToEpoch("2026-12-15", 15 * 60) };
const snap = (): Snapshot => ({
  now, soc: 58, loadKwNow: 0.5, solarKwNow: 0.3, solarTodayKwh: null, gridOn: true, stale: false,
  settings: {
    slots: [{ time: "01:00", soc: 60, gridCharge: true }], touOn: true, minSoc: 25, gridChargeAmps: 35,
    template: { power: 8000, voltage: 49, enableGeneration: false, enableSell: false },
  },
  schedule: {
    days: [{ date: "2026-12-15", updatedAt: null, outages: [outage] }],
    outages: [outage],
    knownUntil: kyivToEpoch("2026-12-16"),
    recentSequences: [],
  },
  load: () => 0.5, solar: () => 0, solarFactorToday: 0, calibration: null, warnings: [],
});

test("/stop і /start перемикають паузу", async () => {
  const store = memoryStore();
  const deps = { store, snapshot: async () => snap(), live: false };
  expect(await handleCommand("/stop", deps)).toContain("на паузу");
  expect(await store.isPaused()).toBe(true);
  expect(await handleCommand("/stop", deps)).toContain("вже на паузі");
  expect(await handleCommand("/start", deps)).toContain("увімкнено");
  expect(await store.isPaused()).toBe(false);
});

test("/status показує батарею, наступне відключення і стан автоматики", async () => {
  const text = await handleCommand("/status@deye_twilight_bot", { store: memoryStore(), snapshot: async () => snap(), live: false });
  expect(text).toContain("58%");
  expect(text).toContain("12:30–15:00");
  expect(text).toContain("✅ вистачить");
  expect(text).toContain("пробний режим");
});

test("невідомий текст — підказка", async () => {
  expect(await handleCommand("привіт", { store: memoryStore(), snapshot: async () => snap(), live: false })).toContain("/status");
});

test("на паузі таблицю не пропонує, а сповіщення лишаються", () => {
  const { messages, state } = tick(snap(), emptyState(), { paused: true });
  expect(messages.some((m) => m.includes("ПРОБНИЙ"))).toBe(false);
  expect(messages.some((m) => m.includes("Графік"))).toBe(true);
  expect(state.table).toBeNull();
});

test("відключення, що вже триває, так і називає", async () => {
  const during = { ...snap(), now: kyivToEpoch("2026-12-15", 13 * 60), gridOn: false };
  const text = await handleCommand("/status", { store: memoryStore(), snapshot: async () => during, live: false });
  expect(text).toContain("Зараз відключення</b>  15.12 12:30–15:00");
});

test("/stop наживо повертає таблицю, що стояла до автоматики", async () => {
  const store = memoryStore();
  const manual = [{ time: "17:00", soc: 100, gridCharge: true }];
  await store.save({ ...emptyState(), manualTable: manual });
  const written: unknown[] = [];
  const text = await handleCommand("/stop", {
    store, snapshot: async () => snap(), live: true,
    apply: async (slots) => (written.push(slots), { ok: true }),
  });
  expect(await store.isPaused()).toBe(true);
  expect(written).toEqual([manual]);
  expect(text).toContain("Повернув твою таблицю");
});

test("/stop наживо: якщо повернути не вийшло, пауза однаково стоїть", async () => {
  const store = memoryStore();
  await store.save({ ...emptyState(), manualTable: [{ time: "17:00", soc: 100, gridCharge: true }] });
  const text = await handleCommand("/stop", {
    store, snapshot: async () => snap(), live: true,
    apply: async () => ({ ok: false, problem: "немає зв'язку", retryable: true }),
  });
  expect(await store.isPaused()).toBe(true);
  expect(text).toContain("Постав її вручну");
});

test("/status: сонце від ранку, HTML екранується", async () => {
  const s = { ...snap(), solarTodayKwh: 1.25, solar: () => 0.2 };
  s.settings = { ...s.settings!, slots: [{ time: "01:00", soc: 60, gridCharge: true }] };
  const text = await handleCommand("/status", { store: memoryStore(), snapshot: async () => s, live: false });
  expect(text).toContain("сьогодні 1,3 кВт·год");
  expect(text).toContain("до вечора");
  expect(text).toMatch(/<pre>[^<]*<\/pre>/);
  // Жодних незакритих чи сторонніх тегів, крім дозволених Telegram.
  const tags = [...text.matchAll(/<\/?([a-z]+)/g)].map((m) => m[1]);
  expect(tags.every((t) => ["b", "i", "pre"].includes(t!))).toBe(true);
});

test("глядач бачить лише /status і /dashboard, /stop і /start йому недоступні", async () => {
  const store = memoryStore();
  const deps = { store, snapshot: async () => snap(), live: true, role: "viewer" as const, baseUrl: "https://x.app" };
  expect(await handleCommand("/stop", deps)).toContain("лише власнику");
  expect(await store.isPaused()).toBe(false);
  const hello = await handleCommand("/start", deps);
  expect(hello).not.toContain("/stop");
  expect(await store.isPaused()).toBe(false);
  expect(await handleCommand("/status", deps)).toContain("58%");
  expect(await handleCommand("/dashboard", deps)).toContain("https://x.app/api/dashboard");
  expect(await handleCommand("що?", deps)).not.toContain("/start");
});
