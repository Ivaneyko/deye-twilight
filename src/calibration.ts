import { addDays, HOUR, kyivDate, kyivHour, kyivToEpoch, MINUTE } from "./time.ts";
import type { PowerForecast } from "./weather.ts";

/** 5-хвилинний замір станції з історії Deye. */
export interface Sample {
  ts: number;
  loadKw: number;
  solarKw: number;
  soc: number | null;
}

/** Що ми знаємо з власної історії; рахується раз на добу. */
export interface Calibration {
  date: string;
  /** Споживання для кожної години доби (кВт), яке не перевищується 9 днів з 10. */
  loadKw: number[];
  /** Частка прогнозу сонця, яку панелі дають щонайменше 4 дні з 5. */
  solarLow: number;
  /** Звичайна (медіанна) частка прогнозу сонця. */
  solarTypical: number;
  /** Скільки днів пішло в оцінку сонця. */
  solarDays: number;
  /** Коли батарея востаннє була повною (≥99%) — для калібрувального циклу. */
  lastFullAt: number | null;
}

export const HISTORY_DAYS = 21;
const LOAD_QUANTILE = 0.9;
const SOLAR_QUANTILE = 0.2;
/** Якщо придатних днів для оцінки сонця замало. */
const FALLBACK_SOLAR = { low: 0.15, typical: 0.45 };

export function quantile(values: number[], p: number): number {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)))]!;
}

/** Енергія (кВт·год) за заміри; пропуски довші за 10 хв не домальовуємо. */
function energy(samples: Sample[], pick: (s: Sample) => number): number {
  let kwh = 0;
  for (let i = 1; i < samples.length; i++) {
    const dt = Math.min(samples[i]!.ts - samples[i - 1]!.ts, 10 * MINUTE);
    kwh += (pick(samples[i - 1]!) * dt) / HOUR;
  }
  return kwh;
}

/**
 * Для кожної години доби — середнє за цю годину в кожен із днів,
 * а з цих днів — рівень, якого не перевищують 9 з 10.
 * Так піки (індукція, насос) у звичні години вже враховані.
 */
export function loadProfile(samples: Sample[]): number[] {
  if (!samples.length) throw new Error("Немає історії споживання");
  const perDayHour = Map.groupBy(samples, (s) => `${kyivDate(s.ts)}|${kyivHour(s.ts)}`);
  const byHour: number[][] = Array.from({ length: 24 }, () => []);
  for (const [key, list] of perDayHour) {
    const hour = Number(key.split("|")[1]);
    byHour[hour]!.push(list.reduce((sum, s) => sum + s.loadKw, 0) / list.length);
  }
  const all = byHour.flat();
  const fallback = quantile(all, LOAD_QUANTILE);
  return byHour.map((list) => (list.length ? quantile(list, LOAD_QUANTILE) : fallback));
}

/**
 * Частка прогнозу, яку панелі справді дали, по днях. `potential` — що обіцяв
 * прогноз для твоїх панелей (кВт). Дні, коли батарея була повна, пропускаємо:
 * тоді генерацію обмежувала не погода, а відсутність місця.
 */
export function solarRatios(samples: Sample[], potential: PowerForecast, today: string): number[] {
  const ratios: number[] = [];
  for (const [date, list] of Map.groupBy(samples, (s) => kyivDate(s.ts))) {
    if (date >= today) continue;
    if (list.some((s) => (s.soc ?? 0) >= 97 && s.solarKw > 0.05)) continue;
    let forecast = 0;
    for (let ts = kyivToEpoch(date); ts < kyivToEpoch(addDays(date, 1)); ts += HOUR) forecast += potential(ts);
    if (forecast < 0.5) continue; // похмурий прогноз нічого не каже про точність
    ratios.push(energy(list.toSorted((a, b) => a.ts - b.ts), (s) => s.solarKw) / forecast);
  }
  return ratios;
}

export function calibrate(samples: Sample[], potential: PowerForecast | null, today: string): Calibration {
  const ratios = potential ? solarRatios(samples, potential, today) : [];
  const enough = ratios.length >= 5;
  return {
    date: today,
    loadKw: loadProfile(samples),
    solarLow: enough ? Math.min(1, quantile(ratios, SOLAR_QUANTILE)) : FALLBACK_SOLAR.low,
    solarTypical: enough ? Math.min(1, quantile(ratios, 0.5)) : FALLBACK_SOLAR.typical,
    solarDays: ratios.length,
    lastFullAt: samples.findLast((s) => (s.soc ?? 0) >= 99)?.ts ?? null,
  };
}

/**
 * Частка прогнозу на решту сьогодні: якщо від ранку вже видно, як світить,
 * беремо фактичну, але в межах між обережною і звичайною.
 */
export function todaySolarFactor(cal: Calibration, actualKwh: number | null, forecastSoFarKwh: number): number {
  if (actualKwh == null || forecastSoFarKwh < 0.5) return cal.solarLow;
  const ratio = actualKwh / forecastSoFarKwh;
  return Math.min(cal.solarTypical, Math.max(cal.solarLow, ratio));
}

export const profileForecast =
  (profile: number[]): PowerForecast =>
  (ts) =>
    profile[kyivHour(ts)]!;
