import { expect, test } from "bun:test";
import { handleCommand, statusKeyboard } from "../src/bot.ts";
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
  expect(text).toContain("Пробний режим");
});

test("невідомий текст — підказка", async () => {
  expect(await handleCommand("привіт", { store: memoryStore(), snapshot: async () => snap(), live: false })).toContain("/status");
});

test("на паузі таблицю не пропонує, а сповіщення лишаються", () => {
  const { messages, state, scheduleNews } = tick(snap(), emptyState(), { paused: true });
  expect(messages.some((m) => m.includes("ПРОБНИЙ"))).toBe(false);
  expect(scheduleNews).toContain("Графік");
  expect(state.table).toBeNull();
});

test("відключення, що вже триває, так і називає", async () => {
  const during = { ...snap(), now: kyivToEpoch("2026-12-15", 13 * 60), gridOn: false };
  const text = await handleCommand("/status", { store: memoryStore(), snapshot: async () => during, live: false });
  expect(text).toContain("Зараз відключення</b> — світло дадуть о 15:00 (через 2 год)");
  expect(text.split("\n")[0]).toContain("Батареї вистачить до кінця відключення");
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
  expect(text).toContain("за сьогодні панелі виробили 1,3 кВт·год (≈8% батареї)");
  expect(text).toContain("до заходу сонця панелі ще дадуть ≈2,8 кВт·год");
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

test("/status пояснює можливе відключення і чому заряд знизиться", async () => {
  const text = await handleCommand("/status", { store: memoryStore(), snapshot: async () => snap(), live: true });
  expect(text).toContain("Графік на завтра ще не опублікували");
  expect(text).toContain("одразу після 00:00");
  expect(text).toContain("сьогодні 12:30–15:00");
  expect(text).not.toContain("<pre>"); // таблиця — у /inverter
});

test("/inverter показує таблицю й пояснює, як її читати", async () => {
  const text = await handleCommand("/inverter", { store: memoryStore(), snapshot: async () => snap(), live: true, role: "viewer" });
  expect(text).toContain("<pre>01:00–01:00  не нижче 60%</pre>");
  expect(text).toContain("мінімуму 25%");
});

test("дружині /status без рядків про автоматику", async () => {
  const text = await handleCommand("/status", { store: memoryStore(), snapshot: async () => snap(), live: true, role: "viewer" });
  expect(text).not.toContain("Автоматика");
  expect(text).toContain("батареї вистачить на ~");
});

test("/status: першим рядком головне — і червоний, коли не вистачає", async () => {
  const ok = await handleCommand("/status", { store: memoryStore(), snapshot: async () => snap(), live: true });
  expect(ok.split("\n")[0]).toBe("🟢 <b>Усе гаразд — батареї вистачить на всі відключення</b>");
  expect(ok).toContain("Відключення через 2 год 30 хв</b> — сьогодні 12:30–15:00");
  const low = await handleCommand("/status", { store: memoryStore(), snapshot: async () => ({ ...snap(), soc: 26, load: () => 3 }), live: true });
  expect(low.split("\n")[0]).toContain("🔴");
  expect(low.split("\n")[0]).toContain("не вистачить");
});

test("кнопки під /status: оновити, дашборд з робочим посиланням, налаштування", () => {
  process.env.TELEGRAM_BOT_TOKEN ??= "test-token";
  const kb = statusKeyboard("https://x.app", Date.now());
  expect(kb[0]![0]).toEqual({ text: "🔄 Оновити", callback_data: "status" });
  expect(kb[0]![1]!.url).toStartWith("https://x.app/api/dashboard?t=");
  expect(kb[1]![0]!.callback_data).toBe("inverter");
});

test("/status: час роботи батареї з урахуванням сонця", async () => {
  const status = async (loadKwNow: number, solarKwNow: number) =>
    handleCommand("/status", { store: memoryStore(), snapshot: async () => ({ ...snap(), soc: 100, loadKwNow, solarKwNow }), live: false });
  expect(await status(2.31, 2.4)).toContain("сонце зараз покриває все споживання, батарея не витрачається");
  // 75% від 16 кВт·год = 12 кВт·год на 1,5 кВт (3 - 1,5 від сонця) — близько 8 год.
  expect(await status(3, 1.5)).toContain("з таким споживанням (за вирахуванням сонця) батареї вистачить на ~7 год");
});
