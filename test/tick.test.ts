import { expect, test } from "bun:test";
import type { Snapshot } from "../src/engine.ts";
import { emptyState } from "../src/state.ts";
import { errorMessage, tick } from "../src/tick.ts";
import type { InverterSettings } from "../src/deye.ts";
import { kyivToEpoch } from "../src/time.ts";

const now = kyivToEpoch("2026-12-15", 23 * 60 + 30);
const outage = { start: kyivToEpoch("2026-12-16", 6 * 60), end: kyivToEpoch("2026-12-16", 9 * 60 + 30) };
const snap = (over: Partial<Snapshot> = {}): Snapshot => ({
  now, soc: 45, loadKwNow: 0.5, solarKwNow: 0, solarTodayKwh: null, gridOn: true, stale: false, settings: null,
  schedule: {
    days: [
      { date: "2026-12-15", updatedAt: null, outages: [] },
      { date: "2026-12-16", updatedAt: null, outages: [outage] },
    ],
    outages: [outage],
    knownUntil: kyivToEpoch("2026-12-17"),
    recentSequences: [],
  },
  load: () => 0.5, solar: () => 0, solarFactorToday: 0, calibration: null, warnings: [],
  ...over,
});

test("перший запуск: графік і пропозиція таблиці, нічого не записано", () => {
  const { state, messages, scheduleNews } = tick(snap(), emptyState());
  expect(scheduleNews).toContain("06:00–09:30");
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

const settings = (soc: number): InverterSettings => ({
  slots: ["01:00", "05:00", "09:00", "13:00", "17:00", "21:00"].map((time) => ({ time, soc, gridCharge: true })),
  template: { power: 8000, voltage: 49, enableGeneration: false, enableSell: false },
  touOn: true, minSoc: 25, gridChargeAmps: 35,
});

test("наживо: порівнює з інвертором і запам'ятовує таблицю користувача", () => {
  const r = tick(snap({ settings: settings(25) }), emptyState(), { live: true });
  expect(r.write).not.toBeNull();
  expect(r.state.manualTable).toEqual(settings(25).slots);
  expect(r.messages.some((m) => m.includes("ПРОБНИЙ"))).toBe(false);
});

test("наживо: зайвий заряд не переписує частіше ніж раз на годину, нестачу — одразу", () => {
  const justWrote = { ...emptyState(), writes: [now - 10 * 60_000] };
  // 100% всюди — зайве, але минуло лише 10 хв.
  expect(tick(snap({ settings: settings(100) }), justWrote, { live: true }).write).toBeNull();
  // 25% всюди — нижче потрібного, пишемо попри обмеження.
  expect(tick(snap({ settings: settings(25) }), justWrote, { live: true }).write).not.toBeNull();
});

test("наживо без налаштувань інвертора нічого не пише", () => {
  expect(tick(snap({ settings: null }), emptyState(), { live: true }).write).toBeNull();
});

test("наживо: Time of Use вимкнено — попередження, без запису", () => {
  const r = tick(snap({ settings: { ...settings(25), touOn: false } }), emptyState(), { live: true });
  expect(r.write).toBeNull();
  expect(r.messages.some((m) => m.includes("Time of Use"))).toBe(true);
});

test("однакове попередження — не частіше разу на годину", () => {
  const warn = { warnings: ["Не вдалося прочитати налаштування інвертора: x"] };
  const first = tick(snap(warn), emptyState());
  expect(first.messages.filter((m) => m.includes("налаштування")).length).toBe(1);
  const again = tick(snap({ ...warn, now: now + 15 * 60_000 }), first.state);
  expect(again.messages.some((m) => m.includes("налаштування"))).toBe(false);
});

test("прочитані налаштування зберігаються для бота й дашборду", () => {
  const r = tick(snap({ settings: settings(60) }), emptyState());
  expect(r.state.settings?.value.minSoc).toBe(25);
  expect(r.state.settings?.at).toBe(now);
});

test("нагадування за годину до відключення — один раз, усім", () => {
  const before = outage.start - 60 * 60_000;
  const r = tick(snap({ now: before }), emptyState());
  expect(r.broadcast).toHaveLength(1);
  expect(r.broadcast[0]).toContain("Через 1 год, о 06:00, вимкнуть світло до 09:30");
  expect(r.broadcast[0]).toContain("вистачить ✅");
  expect(tick(snap({ now: before + 15 * 60_000 }), r.state).broadcast).toEqual([]);
  // Ще рано.
  expect(tick(snap({ now: outage.start - 75 * 60_000 }), emptyState()).broadcast).toEqual([]);
});

test("нагадування попереджає, коли не вистачить", () => {
  const r = tick(snap({ now: outage.start - 30 * 60_000, soc: 26, load: () => 3 }), emptyState());
  expect(r.broadcast[0]).toContain("🔴");
  expect(r.broadcast[0]).toContain("не вмикайте бойлер");
});

test("велике споживання під час відключення: тривога лише якщо втрималось, потім — відбій", () => {
  const during = (minutes: number, over: Partial<Snapshot>) =>
    snap({ now: outage.start + minutes * 60_000, gridOn: false, ...over });
  // Духовка: 4 кВт при 40% — сяде о ~07:35, а світло о 09:30.
  const first = tick(during(60, { soc: 40, loadKwNow: 4 }), emptyState());
  expect(first.broadcast).toEqual([]); // може бути чайник — чекаємо підтвердження
  const second = tick(during(75, { soc: 37, loadKwNow: 4 }), first.state);
  expect(second.broadcast).toHaveLength(1);
  expect(second.broadcast[0]).toContain("Будинок зараз бере 4,00 кВт");
  expect(second.broadcast[0]).toContain("світло за графіком о 09:30");
  expect(second.broadcast[0]).toMatch(/тримайте в середньому до 0,\d кВт/);
  // Ще чверть години так само — не повторюємо в ту ж годину.
  expect(tick(during(90, { soc: 34, loadKwNow: 4 }), second.state).broadcast).toEqual([]);
  const calm = tick(during(90, { soc: 34, loadKwNow: 0.4 }), second.state);
  expect(calm.broadcast).toEqual(["✅ Споживання впало до 0,40 кВт — батареї (34%) вистачить до світла о 09:30."]);
  expect(tick(during(105, { soc: 33, loadKwNow: 0.4 }), calm.state).broadcast).toEqual([]);
});

test("коротке велике споживання (чайник) не тривожить", () => {
  const during = (minutes: number, over: Partial<Snapshot>) =>
    snap({ now: outage.start + minutes * 60_000, gridOn: false, ...over });
  const kettle = tick(during(60, { soc: 40, loadKwNow: 2.5 }), emptyState());
  expect(tick(during(75, { soc: 39, loadKwNow: 0.4 }), kettle.state).broadcast).toEqual([]);
});

test("нагадування підказує, скільки можна споживати", () => {
  const r = tick(snap({ now: outage.start - 60 * 60_000 }), emptyState());
  expect(r.broadcast[0]).toMatch(/будинок може брати в середньому до \d+,\d кВт/);
});
