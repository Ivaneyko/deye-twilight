import { expect, test } from "bun:test";
import { slotAt, type TouSlot } from "../src/planner.ts";
import { kyivToEpoch, MINUTE } from "../src/time.ts";
import { buildTable, desiredLevels, quantize, sameTable, SLOTS, updateReason, validateTable } from "../src/tou.ts";

const now = kyivToEpoch("2026-12-15", 23 * 60 + 30); // 23:30
const STEP = 5 * MINUTE;
/** Рівні на добу: за замовчуванням 60, з перевизначенням проміжків [від, до) у хвилинах від now. */
const day = (...parts: [number, number, number | null][]) =>
  Array.from({ length: 288 }, (_, i) => {
    const part = parts.find(([a, b]) => i * 5 >= a && i * 5 < b);
    return part ? part[2] : 60;
  });

/** Таблиця ніде не нижча за потрібне. */
const covers = (table: TouSlot[], levels: (number | null)[]) =>
  levels.every((want, i) => want == null || slotAt(table, now + i * STEP).soc >= want);

test("округлення вгору до 5%", () => {
  expect([quantize(60), quantize(60.2), quantize(61), quantize(99.9)]).toEqual([60, 65, 65, 100]);
});

test("завжди рівно 6 проміжків, відсортованих за часом", () => {
  const table = buildTable(day(), now);
  expect(table).toHaveLength(SLOTS);
  expect(table.map((s) => s.time)).toEqual(table.map((s) => s.time).toSorted());
  expect(table.every((s) => s.soc === 60 && Number(s.time.slice(3)) % 5 === 0)).toBe(true);
});

test("під час відключення ставить рівень наступного вікна", () => {
  // Відключення 06:00–09:30 (390..600 хв від 23:30), після нього треба 80%.
  const levels = day([390, 600, null], [600, 780, 80]);
  const table = buildTable(levels, now);
  expect(covers(table, levels)).toBe(true);
  expect(slotAt(table, now + 400 * MINUTE).soc).toBe(80);
});

test("стискає складний план, не опускаючи рівні", () => {
  const levels = day(
    [0, 60, 70], [60, 120, null], [120, 200, 85], [200, 260, 65], [260, 300, null],
    [300, 400, 90], [400, 500, 75], [500, 560, null], [560, 700, 95], [700, 800, 70],
  );
  const table = buildTable(levels, now);
  expect(table).toHaveLength(SLOTS);
  expect(covers(table, levels)).toBe(true);
});

test("цикл через північ: останній проміжок діє до першого", () => {
  const table = buildTable(day([0, 120, 90]), now); // 23:30–01:30 потрібно 90%
  expect(slotAt(table, kyivToEpoch("2026-12-16", 30)).soc).toBe(90);
  expect(slotAt(table, kyivToEpoch("2026-12-16", 12 * 60)).soc).toBe(60);
});

test("коли переписувати таблицю", () => {
  const levels = day([0, 120, 90]);
  const table = buildTable(levels, now);
  expect(updateReason(null, levels, now)?.kind).toBe("initial");
  expect(updateReason(table, levels, now)).toBeNull();
  // Через 15 хв той самий план — без змін.
  expect(updateReason(table, levels.slice(3).concat([60, 60, 60]), now + 15 * MINUTE)).toBeNull();
  // Потрібно більше — одразу.
  expect(updateReason(table, day([0, 120, 95]), now)).toMatchObject({ kind: "unsafe" });
  expect(updateReason(table, day([0, 120, 95]), now)!.text).toContain("потрібно 95%");
  // Трохи менше — ні; сильно менше понад годину — так.
  expect(updateReason(table, day([0, 120, 85]), now)).toBeNull();
  expect(updateReason(table, day([0, 120, 60]), now)?.kind).toBe("waste");
});

test("ігнорує відключення при порівнянні", () => {
  const table = buildTable(day(), now);
  expect(updateReason(table, day([300, 500, null]), now)).toBeNull();
});

test("за межами відомого графіка тримає аварійний запас", () => {
  const levels = desiredLevels([{ ts: now, soc: 72 }, { ts: now + STEP, soc: null }], now, () => 60);
  expect(levels.slice(0, 3)).toEqual([75, null, 60]);
});

test("перевірка таблиці перед записом", () => {
  const table = buildTable(day(), now);
  expect(() => validateTable(table, 25)).not.toThrow();
  expect(() => validateTable(table.slice(1), 25)).toThrow("проміжків");
  expect(() => validateTable(table.map((s) => ({ ...s, soc: 20 })), 25)).toThrow("поза межами");
  expect(() => validateTable(table.map((s, i) => (i ? s : { ...s, time: "01:03" })), 25)).toThrow("час");
  expect(sameTable(table, table.toReversed())).toBe(true);
  expect(sameTable(table, table.map((s) => ({ ...s, soc: 65 })))).toBe(false);
});

test("край доби, що збігається з «зараз», не викликає переписування", () => {
  // Зараз потрібно 40%, а за 23,5 год — 45%: таблиця може тримати лише одне.
  const levels = day([0, 60, 40], [1380, 1440, 45]);
  const table = buildTable(levels, now);
  const later = day([0, 45, 40], [1365, 1440, 45]);
  expect(updateReason(table, later, now + 15 * MINUTE)).toBeNull();
});
