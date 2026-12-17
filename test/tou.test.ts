import { expect, test } from "bun:test";
import { slotAt, type Level, type TouSlot } from "../src/planner.ts";
import { kyivToEpoch, MINUTE } from "../src/time.ts";
import {
  buildTable, desiredLevels, formatTable, quantize, sameTable, SLOTS, updateReason, validateTable,
} from "../src/tou.ts";

const now = kyivToEpoch("2026-12-15", 23 * 60 + 30); // 23:30
const STEP = 5 * MINUTE;
const hold = (floor = 25): Level => ({ soc: 100, grid: false, floor });
const charge = (soc: number, floor = soc): Level => ({ soc, grid: true, floor });
const drain = (soc: number, floor = 25): Level => ({ soc, grid: false, floor });
/** Рівні на добу: за замовчуванням «тримати», з перевизначенням [від, до) у хвилинах від now. */
const day = (...parts: [number, number, Level | null][]) =>
  Array.from({ length: 288 }, (_, i) => parts.find(([a, b]) => i * 5 >= a && i * 5 < b)?.[2] ?? hold());

/** Таблиця ніде не слабша за потрібне: не дозволяє розряд нижче floor і дозаряджає, де треба. */
const covers = (table: TouSlot[], levels: (Level | null)[]) =>
  levels.every((want, i) => {
    if (!want) return true;
    const slot = slotAt(table, now + i * STEP);
    return slot.soc >= want.floor && (!want.grid || (slot.gridCharge && slot.soc >= want.soc));
  });

test("округлення вгору до 5%", () => {
  expect([quantize(60), quantize(60.2), quantize(61), quantize(99.9)]).toEqual([60, 65, 65, 100]);
});

test("без потреб — уся доба «тримати заряд», рівно 6 проміжків по порядку", () => {
  const table = buildTable(day(), now);
  expect(table).toHaveLength(SLOTS);
  expect(table.every((s) => s.soc === 100 && !s.gridCharge)).toBe(true);
  expect(table.map((s) => s.time)).toEqual(table.map((s) => s.time).toSorted());
});

test("дозаряд перед відключенням, під час відключення — рівень наступного вікна", () => {
  // 01:30–06:30 дозарядити до 60%, 06:30–10:00 відключення, далі тримати.
  const levels = day([120, 420, charge(60)], [420, 630, null]);
  const table = buildTable(levels, now);
  expect(covers(table, levels)).toBe(true);
  expect(slotAt(table, now + 200 * MINUTE)).toMatchObject({ soc: 60, gridCharge: true });
});

test("стиснення складного плану не послаблює захисту", () => {
  const levels = day(
    [0, 60, charge(70)], [60, 120, null], [120, 200, hold(60)], [200, 260, charge(85)], [260, 300, null],
    [300, 400, drain(30)], [400, 500, charge(100)], [500, 560, null], [560, 700, charge(95)], [700, 800, hold(70)],
  );
  const table = buildTable(levels, now);
  expect(table).toHaveLength(SLOTS);
  expect(covers(table, levels)).toBe(true);
});

test("тримати поруч із дозарядом: об'єднання не опускає нижче потрібного", () => {
  // Тримати, коли треба щонайменше 70%, поряд із дозарядом лише до 40%.
  const levels = day([0, 600, hold(70)], [600, 1440, charge(40)]);
  const table = buildTable(levels, now);
  expect(covers(table, levels)).toBe(true);
});

test("коли переписувати таблицю", () => {
  const levels = day([0, 120, charge(90)]);
  const table = buildTable(levels, now);
  expect(updateReason(null, levels, now)?.kind).toBe("initial");
  expect(updateReason(table, levels, now)).toBeNull();
  // Через 15 хв той самий план — без змін.
  expect(updateReason(table, levels.slice(3).concat([hold(), hold(), hold()]), now + 15 * MINUTE)).toBeNull();
  // Треба більший дозаряд — одразу.
  const more = updateReason(table, day([0, 120, charge(95, 60)]), now);
  expect(more).toMatchObject({ kind: "unsafe" });
  expect(more!.text).toContain("дозарядити до 95%");
  // Дозаряд уже не потрібен — не терміново, але понад годину відрізняється.
  expect(updateReason(table, day(), now)?.kind).toBe("waste");
});

test("розряд нижче потрібного — небезпечно", () => {
  const table = buildTable(day([0, 1440, drain(30)]), now);
  expect(updateReason(table, day([0, 1440, hold(50)]), now)?.kind).toBe("unsafe");
  // З поточною таблицею батарея опуститься до 45% — небезпечно, з поясненням.
  const low = updateReason(table, day([0, 1440, hold(50)]), now, () => 45);
  expect(low).toMatchObject({ kind: "unsafe" });
  expect(low!.text).toContain("з поточною таблицею буде ~45%");
});

test("низький рівень у таблиці, до якого батарея не встигне сісти, — не небезпека", () => {
  // Таблиця дозволяє розряд до 30%, план хоче не нижче 50%, але батарея повна й не сяде.
  const table = buildTable(day([0, 1440, drain(30)]), now);
  expect(updateReason(table, day([0, 1440, hold(50)]), now, () => 100)?.kind).not.toBe("unsafe");
});

test("ігнорує відключення при порівнянні", () => {
  const table = buildTable(day(), now);
  expect(updateReason(table, day([300, 500, null]), now)).toBeNull();
});

test("край доби, що збігається з «зараз», не викликає переписування", () => {
  const levels = day([0, 60, charge(40)], [1380, 1440, charge(45)]);
  const table = buildTable(levels, now);
  const later = day([0, 45, charge(40)], [1365, 1440, charge(45)]);
  expect(updateReason(table, later, now + 15 * MINUTE)).toBeNull();
});

test("за межами відомого плану — дозаряд до запасного рівня", () => {
  const levels = desiredLevels(
    [{ ts: now, level: charge(72) }, { ts: now + STEP, level: null }],
    now,
    () => 60,
  );
  expect(levels.slice(0, 3)).toEqual([charge(75), null, charge(60)]);
});

test("перевірка таблиці перед записом і людський опис", () => {
  const table = buildTable(day([0, 120, charge(60)], [120, 300, drain(30)]), now);
  expect(() => validateTable(table, 25)).not.toThrow();
  expect(() => validateTable(table.slice(1), 25)).toThrow("проміжків");
  expect(() => validateTable(table.map((s) => ({ ...s, soc: 20 })), 25)).toThrow("поза межами");
  expect(() => validateTable(table.map((s, i) => (i ? s : { ...s, time: "01:03" })), 25)).toThrow("час");
  expect(sameTable(table, table.toReversed())).toBe(true);
  expect(sameTable(table, table.map((s) => ({ ...s, gridCharge: !s.gridCharge })))).toBe(false);
  const text = formatTable(table);
  expect(text).toContain("не нижче 60%");
  expect(text).toContain("віддати в будинок до 30%");
  expect(text).toContain("тримати заряд");
});
