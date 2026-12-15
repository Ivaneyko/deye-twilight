import { calibrate, HISTORY_DAYS, profileForecast, todaySolarFactor, type Calibration } from "./calibration.ts";
import { config } from "./config.ts";
import { Deye, type InverterSettings } from "./deye.ts";
import { fetchSchedule, mergeIntervals, type Interval, type OutageSchedule } from "./outages.ts";
import { makePlan, type Plan } from "./planner.ts";
import { addDays, HOUR, kyivDate, kyivToEpoch, MINUTE } from "./time.ts";
import { fetchPastSolarForecasts, fetchSolarForecast, type PowerForecast } from "./weather.ts";

const DAY = 24 * HOUR;
/** Якщо архів графіків недоступний. */
const DEFAULT_OUTAGE_HOURS = 4;

export interface Snapshot {
  now: number;
  soc: number;
  loadKwNow: number | null;
  solarKwNow: number | null;
  gridOn: boolean | null;
  stale: boolean;
  settings: InverterSettings | null;
  schedule: OutageSchedule;
  /** Споживання за годинами (кВт), з власної історії. */
  load: PowerForecast;
  /** Сонце, на яке план покладається (кВт): прогноз × частка з власної історії. */
  solar: PowerForecast;
  /** Частка прогнозу сонця на решту сьогодні. */
  solarFactorToday: number;
  calibration: Calibration | null;
  warnings: string[];
}

export interface Cache {
  calibration?: Calibration | null;
}

/** Профіль споживання й частка сонця з власної історії станції (раз на добу). */
async function loadCalibration(deye: Deye, today: string, warnings: string[]): Promise<Calibration> {
  const dates = Array.from({ length: HISTORY_DAYS }, (_, i) => addDays(today, i - HISTORY_DAYS));
  const [samples, past] = await Promise.all([
    deye.samples(dates),
    fetchPastSolarForecasts(dates[0]!, dates.at(-1)!).catch((e: Error) => {
      warnings.push(`Не вдалося звірити сонце з минулими прогнозами (${e.message}), беру обережну оцінку`);
      return null;
    }),
  ]);
  return calibrate(samples, past, today);
}

export async function snapshot(cache: Cache = {}): Promise<Snapshot> {
  const now = Math.floor(Date.now() / (5 * MINUTE)) * 5 * MINUTE;
  const today = kyivDate(now);
  const warnings: string[] = [];
  const deye = await Deye.connect();

  const calibrationTask =
    cache.calibration?.date === today
      ? Promise.resolve(cache.calibration)
      : loadCalibration(deye, today, warnings);

  const [current, calibration, settings, schedule, potential] = await Promise.all([
    deye.now(),
    calibrationTask,
    deye.settings().catch((e: Error) => {
      warnings.push(`Не вдалося прочитати налаштування інвертора: ${e.message}`);
      return null;
    }),
    fetchSchedule(config.outageGroup, today),
    fetchSolarForecast().catch((e: Error) => {
      warnings.push(`Без прогнозу сонця (${e.message}), рахую, що його не буде`);
      return null;
    }),
  ]);

  // Скільки прогноз обіцяв від ранку до зараз — щоб звірити з тим, що панелі вже дали.
  let forecastSoFar = 0;
  if (potential) {
    for (let ts = kyivToEpoch(today); ts < now; ts += HOUR) forecastSoFar += potential(ts) * Math.min(1, (now - ts) / HOUR);
  }
  const factorToday = todaySolarFactor(calibration, current.solarTodayKwh, forecastSoFar);
  const tomorrow = kyivToEpoch(addDays(today, 1));

  return {
    now,
    soc: current.soc,
    loadKwNow: current.loadKw,
    solarKwNow: current.solarKw,
    gridOn: current.gridOn,
    stale: !current.updatedAt || now - current.updatedAt > 30 * MINUTE,
    settings,
    schedule,
    load: profileForecast(calibration.loadKw),
    solar: potential
      ? (ts) => potential(ts) * (ts < tomorrow ? factorToday : calibration.solarLow)
      : () => 0,
    solarFactorToday: factorToday,
    calibration,
    warnings,
  };
}

export interface Outlook {
  /** Відомі відключення плюс прогнозні на день, графіка якого ще немає. */
  outages: Interval[];
  /** До цього моменту рахуємо план (щонайменше доба наперед). */
  until: number;
  /** З цього моменту відключення — можливе, а не з графіка. */
  forecastFrom: number | null;
  /** На яку тривалість можливого відключення готуємося, годин. */
  assumedHours: number;
  notes: string[];
}

/**
 * Що чекати попереду. Графік на завтра публікують увечері, буває після 22:00,
 * а відключення може початися одразу після півночі або тривати через північ.
 * Тож за межами відомого графіка готуємося до відключення, що починається
 * одразу, тривалістю як найдовше заплановане за останні тижні.
 * Коли графік опублікують, наступний запуск усе перерахує.
 */
export function outlook(snap: Snapshot): Outlook {
  const { now, gridOn, schedule } = snap;
  const notes: string[] = [];
  let outages = schedule.outages;

  const ongoing = outages.find((o) => now >= o.start && now < o.end);
  if (gridOn === true && ongoing) {
    // Світло дали раніше або відключення скасували: решту цього вікна не чекаємо.
    outages = outages.filter((o) => o !== ongoing);
    notes.push("За графіком зараз відключення, але світло є: рахую, що його вже дали.");
  }
  if (gridOn === false && !ongoing) {
    notes.push("Світла немає поза графіком. План рахує, що воно є, тож не покладайся на нього.");
  }

  const hours = schedule.longestRecentHours ?? DEFAULT_OUTAGE_HOURS;
  const from = Math.max(now, schedule.knownUntil);
  // Якщо відоме відключення триває до кінця графіка, можливе — його продовження.
  const touching = outages.find((o) => o.end >= schedule.knownUntil && o.start < schedule.knownUntil);
  const assumed = { start: from, end: Math.max(from, (touching?.start ?? from) + hours * HOUR) };
  if (schedule.knownUntil <= now) notes.push("Графіка на сьогодні немає: тримаю заряд на можливе відключення.");
  return {
    outages: mergeIntervals(assumed.end > assumed.start ? [...outages, assumed] : outages),
    until: from + DAY,
    forecastFrom: from,
    assumedHours: hours,
    notes,
  };
}

/** Нижче цього рівня план не опускає батарею. */
export const floorSoc = (snap: Snapshot) =>
  Math.max(snap.settings?.minSoc ?? config.battery.minSoc, config.battery.emergencySoc ?? 0);

export function planFor(snap: Snapshot, look: Outlook = outlook(snap)): Plan {
  const floor = floorSoc(snap);
  return makePlan({
    now: snap.now,
    until: look.until,
    soc: snap.soc,
    outages: look.outages,
    load: (ts) => snap.load(ts) * config.loadMargin + config.idleKw,
    solar: snap.solar,
    battery: { ...config.battery, minSoc: snap.settings?.minSoc ?? config.battery.minSoc },
    reserve: () => floor,
    currentSlots: snap.settings?.touOn ? snap.settings.slots : null,
  });
}
