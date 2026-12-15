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
  };
}

const now = kyivToEpoch("2026-12-15", 10 * 60);
const outage = { start: kyivToEpoch("2026-12-15", 12 * 60 + 30), end: kyivToEpoch("2026-12-15", 15 * 60) };
const snap = (): Snapshot => ({
  now, soc: 58, loadKwNow: 0.5, solarKwNow: 0.3, gridOn: true, stale: false,
  settings: { slots: [{ time: "01:00", soc: 60, gridCharge: true }], touOn: true, minSoc: 25, gridChargeAmps: 35 },
  schedule: {
    days: [{ date: "2026-12-15", updatedAt: null, outages: [outage] }],
    outages: [outage],
    knownUntil: kyivToEpoch("2026-12-16"),
    longestRecentHours: 4,
  },
  load: () => 0.5, solar: () => 0, loadProfile: null, warnings: [],
});

test("/stop і /start перемикають паузу", async () => {
  const store = memoryStore();
  const deps = { store, snapshot: async () => snap() };
  expect(await handleCommand("/stop", deps)).toContain("на паузу");
  expect(await store.isPaused()).toBe(true);
  expect(await handleCommand("/stop", deps)).toContain("вже на паузі");
  expect(await handleCommand("/start", deps)).toContain("увімкнено");
  expect(await store.isPaused()).toBe(false);
});

test("/status показує батарею, наступне відключення і стан автоматики", async () => {
  const text = await handleCommand("/status@deye_twilight_bot", { store: memoryStore(), snapshot: async () => snap() });
  expect(text).toContain("58%");
  expect(text).toContain("12:30–15:00");
  expect(text).toContain("✓ вистачить");
  expect(text).toContain("пробний режим");
});

test("невідомий текст — підказка", async () => {
  expect(await handleCommand("привіт", { store: memoryStore(), snapshot: async () => snap() })).toContain("/status");
});

test("на паузі таблицю не пропонує, а сповіщення лишаються", () => {
  const { messages, state } = tick(snap(), emptyState(), true);
  expect(messages.some((m) => m.includes("ПРОБНИЙ"))).toBe(false);
  expect(messages.some((m) => m.includes("Графік"))).toBe(true);
  expect(state.table).toBeNull();
});

test("відключення, що вже триває, так і називає", async () => {
  const during = { ...snap(), now: kyivToEpoch("2026-12-15", 13 * 60), gridOn: false };
  const text = await handleCommand("/status", { store: memoryStore(), snapshot: async () => during });
  expect(text).toContain("Зараз відключення: 15.12 12:30–15:00");
});
