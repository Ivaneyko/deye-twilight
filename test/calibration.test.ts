import { expect, test } from "bun:test";
import { calibrate, loadProfile, quantile, solarRatios, todaySolarFactor, type Sample } from "../src/calibration.ts";
import { HOUR, kyivHour, kyivToEpoch, MINUTE } from "../src/time.ts";

const at = (date: string, h: number, m = 0) => kyivToEpoch(date, h * 60 + m);
/** Доба 5-хвилинних замірів. */
function day(date: string, load: (h: number) => number, solar: (h: number) => number = () => 0, soc = 60): Sample[] {
  return Array.from({ length: 288 }, (_, i) => {
    const ts = at(date, 0) + i * 5 * MINUTE;
    return { ts, loadKw: load(kyivHour(ts)), solarKw: solar(kyivHour(ts)), soc };
  });
}

test("споживання — рівень 9 днів з 10, а не середнє", () => {
  // 9 спокійних днів о 19:00 по 0,3 кВт і один з індукцією 2 кВт.
  const dates = Array.from({ length: 10 }, (_, i) => `2026-12-${String(i + 1).padStart(2, "0")}`);
  const samples = dates.flatMap((d, i) => day(d, (h) => (h === 19 ? (i === 9 ? 2 : i >= 7 ? 1 : 0.3) : 0.2)));
  const profile = loadProfile(samples);
  expect(profile[19]).toBeCloseTo(1); // p90 з [0.3×7, 1, 1, 2]
  expect(profile[3]).toBeCloseTo(0.2);
});

test("частка сонця: факт / прогноз; повні дні й похмурі прогнози пропускаються", () => {
  const potential = (ts: number) => (kyivHour(ts) >= 10 && kyivHour(ts) < 14 ? 2 : 0); // 8 кВт·год на день
  const samples = [
    ...day("2026-12-01", () => 0.3, (h) => (h >= 10 && h < 14 ? 1 : 0)), // 4 з 8 = 0.5
    ...day("2026-12-02", () => 0.3, (h) => (h >= 10 && h < 14 ? 0.2 : 0)), // 0.1
    ...day("2026-12-03", () => 0.3, (h) => (h >= 10 && h < 14 ? 2 : 0), 100), // повна батарея
  ];
  const ratios = solarRatios(samples, potential, "2026-12-15");
  expect(ratios.map((r) => Number(r.toFixed(2)))).toEqual([0.5, 0.1]);
  expect(solarRatios(samples, () => 0, "2026-12-15")).toEqual([]);
});

test("мало днів для оцінки сонця — обережні значення за замовчуванням", () => {
  const cal = calibrate(day("2026-12-01", () => 0.3), null, "2026-12-15");
  expect(cal.solarLow).toBe(0.15);
  expect(cal.solarDays).toBe(0);
});

test("сонце сьогодні — за фактом від ранку, у межах обережна…звична", () => {
  const cal = { date: "", loadKw: [], solarLow: 0.13, solarTypical: 0.46, solarDays: 15, lastFullAt: null };
  expect(todaySolarFactor(cal, null, 5)).toBe(0.13);
  expect(todaySolarFactor(cal, 1, 0.2)).toBe(0.13); // прогноз ще нічого не обіцяв
  expect(todaySolarFactor(cal, 0.1, 4)).toBe(0.13); // похмуро
  expect(todaySolarFactor(cal, 1.2, 4)).toBeCloseTo(0.3);
  expect(todaySolarFactor(cal, 5, 4)).toBe(0.46); // сонячно, але не віримо більше звичного
});

test("квантиль", () => {
  expect(quantile([5, 1, 3, 2, 4], 0.5)).toBe(3);
  expect(quantile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9)).toBe(9);
  expect(quantile([7], 0.2)).toBe(7);
  expect(HOUR).toBe(3600_000);
});
