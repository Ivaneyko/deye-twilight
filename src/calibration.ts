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
  /** Споживання за кожну годину історії поспіль (кВт), від `from`; null — замірів немає. */
  history: { from: number; kw: (number | null)[] };
  /** Частка прогнозу сонця, яку панелі дають щонайменше 4 дні з 5. */
  solarLow: number;
  /** Звичайна (медіанна) частка прогнозу сонця. */
  solarTypical: number;
  /** Скільки днів пішло в оцінку сонця. */
  solarDays: number;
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

export function hourlyHistory(samples: Sample[]): Calibration["history"] {
  const from = kyivToEpoch(kyivDate(Math.min(...samples.map((s) => s.ts))));
  const hours = Map.groupBy(samples, (s) => Math.floor((s.ts - from) / HOUR));
  const kw = Array.from({ length: Math.max(...hours.keys()) + 1 }, (_, h) => {
    const list = hours.get(h);
    return list ? Math.round((list.reduce((sum, s) => sum + s.loadKw, 0) / list.length) * 1000) / 1000 : null;
  });
  return { from, kw };
}

/**
 * Скільки кВт·год понад прогноз `load` будинок справді витратив би за відключення start–end
 * у найважчий із днів історії. Звичні справи (плита, насос) щодня зсуваються, тож дивимося
 * й на годину раніше та пізніше.
 */
export function extraLoadKwh(history: Calibration["history"], load: PowerForecast, start: number, end: number): number {
  const spread = (from: number, kwAt: (hour: number) => number | null | undefined) => {
    let kwh = 0;
    for (let t = from; t < from + end - start; ) {
      const hour = Math.floor((t - history.from) / HOUR);
      const next = Math.min(from + end - start, history.from + (hour + 1) * HOUR);
      const kw = kwAt(hour);
      if (kw == null) return null; // неповний день нічого не доводить
      kwh += (kw * (next - t)) / HOUR;
      t = next;
    }
    return kwh;
  };
  const expected = spread(start, (hour) => load(history.from + hour * HOUR))!;
  let worst = 0;
  const days = Math.ceil(history.kw.length / 24);
  const sinceMidnight = (((start - history.from) % (24 * HOUR)) + 24 * HOUR) % (24 * HOUR);
  for (let d = 0; d < days; d++) {
    for (const shift of [-HOUR, 0, HOUR]) {
      const from = history.from + d * 24 * HOUR + sinceMidnight + shift;
      if (from < history.from) continue;
      worst = Math.max(worst, spread(from, (hour) => history.kw[hour]) ?? 0);
    }
  }
  return Math.max(0, worst - expected);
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
    history: hourlyHistory(samples),
    solarLow: enough ? Math.min(1, quantile(ratios, SOLAR_QUANTILE)) : FALLBACK_SOLAR.low,
    solarTypical: enough ? Math.min(1, quantile(ratios, 0.5)) : FALLBACK_SOLAR.typical,
    solarDays: ratios.length,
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
