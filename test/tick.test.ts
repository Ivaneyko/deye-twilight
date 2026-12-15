import { expect, test } from "bun:test";
import type { Snapshot } from "../src/engine.ts";
import { emptyState } from "../src/state.ts";
import { errorMessage, tick } from "../src/tick.ts";
import { kyivToEpoch } from "../src/time.ts";

const now = kyivToEpoch("2026-12-15", 23 * 60 + 30);
const outage = { start: kyivToEpoch("2026-12-16", 6 * 60), end: kyivToEpoch("2026-12-16", 9 * 60 + 30) };
const snap = (over: Partial<Snapshot> = {}): Snapshot => ({
  now, soc: 45, loadKwNow: 0.5, solarKwNow: 0, gridOn: true, stale: false, settings: null,
  schedule: {
    days: [
      { date: "2026-12-15", updatedAt: null, outages: [] },
      { date: "2026-12-16", updatedAt: null, outages: [outage] },
    ],
    outages: [outage],
    knownUntil: kyivToEpoch("2026-12-17"),
    longestRecentHours: 4,
  },
  load: () => 0.5, solar: () => 0, loadProfile: null, warnings: [],
  ...over,
});

test("перший запуск: графік і пропозиція таблиці, нічого не записано", () => {
  const { state, messages } = tick(snap(), emptyState());
  expect(messages[0]).toContain("06:00–09:30");
  expect(messages.at(-1)).toContain("ПРОБНИЙ РЕЖИМ");
  expect(state.table).toHaveLength(6);
});

test("повторний запуск без змін мовчить", () => {
  const first = tick(snap(), emptyState());
  const second = tick(snap({ now: now + 15 * 60_000, soc: 47 }), first.state);
  expect(second.messages).toEqual([]);
});

test("світла немає поза графіком: одне попередження на годину", () => {
  const first = tick(snap({ gridOn: false }), emptyState());
  expect(first.messages.some((m) => m.includes("поза графіком"))).toBe(true);
  const again = tick(snap({ gridOn: false }), first.state);
  expect(again.messages.some((m) => m.includes("поза графіком"))).toBe(false);
});

test("однакова помилка не спамить", () => {
  const state = emptyState();
  expect(errorMessage(state, new Error("x"), 0)).toContain("x");
  expect(errorMessage(state, new Error("x"), 60_000)).toBeNull();
  expect(errorMessage(state, new Error("y"), 60_000)).toContain("y");
});
