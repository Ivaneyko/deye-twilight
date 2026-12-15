import { expect, test } from "bun:test";
import { calibrationWindow, describeSequence, outlook, type Snapshot } from "../src/engine.ts";
import type { Sequence } from "../src/outages.ts";
import { kyivTime, kyivToEpoch } from "../src/time.ts";

const at = (date: string, h: number, m = 0) => kyivToEpoch(date, h * 60 + m);
const H = 3600_000;
const single = (hours: number): Sequence => ({ source: 0, parts: [{ offset: 0, duration: hours * H }] });
const today = [
  { start: at("2026-12-15", 6), end: at("2026-12-15", 9, 30) },
  { start: at("2026-12-15", 12, 30), end: at("2026-12-15", 15) },
];
const snap = (over: Partial<Snapshot> = {}, outages = today, sequences = [single(4.5)]): Snapshot => ({
  now: at("2026-12-15", 16), soc: 60, loadKwNow: 0.5, solarKwNow: 0, solarTodayKwh: null, gridOn: true, stale: false, settings: null,
  schedule: {
    days: [{ date: "2026-12-15", updatedAt: null, outages }],
    outages,
    knownUntil: at("2026-12-16", 0),
    recentSequences: sequences,
  },
  load: () => 0.5, solar: () => 0, solarFactorToday: 0, calibration: null, warnings: [],
  ...over,
});
const fmt = (o: { start: number; end: number }) => `${kyivTime(o.start)}–${kyivTime(o.end)}`;

test("графіка на завтра немає: можливе відключення одразу з 00:00 на 4,5 год", () => {
  const look = outlook(snap());
  expect(look.forecastFrom).toBe(at("2026-12-16", 0));
  const possible = look.outages.filter((o) => o.start >= look.forecastFrom!);
  expect(possible.map(fmt)).toEqual(["00:00–04:30"]);
});

test("відоме відключення до 24:00 може тривати далі, але загалом не довше за 4,5 год", () => {
  const evening = [{ start: at("2026-12-15", 22), end: at("2026-12-16", 0) }];
  const look = outlook(snap({}, evening));
  expect(look.outages.map(fmt)).toEqual(["22:00–02:30"]);
});

test("графіка взагалі немає: можливе відключення починається зараз", () => {
  const s = snap({ schedule: { days: [], outages: [], knownUntil: at("2026-12-15", 0), recentSequences: [single(3)] } });
  const look = outlook(s);
  expect(look.outages).toEqual([{ start: s.now, end: s.now + 3 * 3600_000 }]);
  expect(look.notes[0]).toContain("Графіка на сьогодні немає");
});

test("світло дали раніше: поточне відключення не чекаємо", () => {
  const look = outlook(snap({ now: at("2026-12-15", 13), gridOn: true }));
  expect(look.outages.some((o) => o.start === today[1]!.start)).toBe(false);
  expect(look.notes[0]).toContain("світло є");
});

test("з кількох послідовностей готується до найважчої, а не до найдовшої", () => {
  // 5 год підряд проти 4 год, світло 1 год, 4 год: друга важча, хоч кожне коротше.
  const double: Sequence = { source: at("2026-12-09", 8), parts: [
    { offset: 0, duration: 4 * H },
    { offset: 5 * H, duration: 4 * H },
  ] };
  const look = outlook(snap({}, today, [single(5), double]));
  const possible = look.outages.filter((o) => o.start >= look.forecastFrom!).map(fmt);
  expect(possible).toEqual(["00:00–04:00", "05:00–09:00"]);
  expect(look.assumedLabel).toBe("4 год, світло 1 год, 4 год (як 09.12)");
});

test("опис послідовності", () => {
  expect(describeSequence(single(3.5))).toBe("3,5 год");
});

test("калібрування: лише якщо батарея понад тиждень не була повною", () => {
  const cal = (lastFullAt: number | null | undefined) =>
    ({ date: "", loadKw: [], solarLow: 0.1, solarTypical: 0.4, solarDays: 10, lastFullAt }) as never;
  const now = at("2026-12-15", 16);
  expect(calibrationWindow(snap({ calibration: cal(now - 2 * 24 * H) }))).toBeNull();
  const due = calibrationWindow(snap({ calibration: cal(now - 8 * 24 * H) }))!;
  expect([kyivTime(due.dischargeFrom), kyivTime(due.chargeFrom), kyivTime(due.chargeUntil)]).toEqual(["17:00", "23:00", "07:00"]);
  expect(calibrationWindow(snap({ calibration: cal(null) }))).not.toBeNull(); // за 21 день жодного разу
  expect(calibrationWindow(snap({ calibration: cal(undefined) }))).toBeNull(); // старий кеш — не знаємо
  expect(calibrationWindow(snap({ soc: 100, calibration: cal(null) }))).toBeNull(); // повна зараз
  // Після півночі триває вчорашній цикл.
  const night = calibrationWindow(snap({ now: at("2026-12-16", 3), calibration: cal(null) }))!;
  expect(night.chargeUntil).toBe(at("2026-12-16", 7));
});
