import { calibrate, HISTORY_DAYS, profileForecast, todaySolarFactor, type Calibration } from "./calibration.ts";
import { config } from "./config.ts";
import { Deye, type InverterSettings } from "./deye.ts";
import { fetchSchedule, mergeIntervals, type Interval, type OutageSchedule, type Sequence } from "./outages.ts";
import { makePlan, type CalibrationWindow, type Plan, type PlanInput } from "./planner.ts";
import { addDays, HOUR, kyivDate, kyivHour, kyivToEpoch, MINUTE } from "./time.ts";
import { fetchPastSolarForecasts, fetchSolarForecast, type PowerForecast } from "./weather.ts";

const DAY = 24 * HOUR;
/** Якщо архів графіків недоступний: одне відключення на 4 год. */
const DEFAULT_SEQUENCE: Sequence = { source: 0, parts: [{ offset: 0, duration: 4 * HOUR }] };

export interface Snapshot {
  now: number;
  soc: number;
  loadKwNow: number | null;
  solarKwNow: number | null;
  /** Скільки панелі дали від початку доби (лічильник інвертора), кВт·год. */
  solarTodayKwh: number | null;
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
  settings?: { at: number; value: InverterSettings } | null;
}

/** Скільки бот і дашборд можуть брати налаштування з кешу замість запиту до інвертора. */
const SETTINGS_FRESH_MS = 30 * 60_000;

export interface SnapshotOptions {
  /**
   * false — брати налаштування з кешу, якщо вони свіжі. Запуск за розкладом читає
   * завжди (йому потрібна правда перед записом), бот і дашборд — з кешу.
   */
  readSettings?: boolean;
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

export async function snapshot(cache: Cache = {}, { readSettings = true }: SnapshotOptions = {}): Promise<Snapshot> {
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
    !readSettings && cache.settings && Date.now() - cache.settings.at < SETTINGS_FRESH_MS
      ? Promise.resolve(cache.settings.value)
      : deye.settings().catch((e: Error) => {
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
    solarTodayKwh: current.solarTodayKwh,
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
  /** До якої послідовності готуємося, людською мовою. */
  assumedLabel: string;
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

  const from = Math.max(now, schedule.knownUntil);
  // Якщо відоме відключення триває до кінця графіка, можливе — його продовження.
  const touching = outages.find((o) => o.end >= schedule.knownUntil && o.start < schedule.knownUntil);
  const anchor = touching?.start ?? from;
  if (schedule.knownUntil <= now) notes.push("Графіка на сьогодні немає: тримаю заряд на можливі відключення.");

  // Приміряємо кожну недавню послідовність на невідому частину й беремо ту,
  // що вимагає найбільшого заряду на її початок (з урахуванням дозаряду між
  // відключеннями). За рівних — довшу загалом.
  const candidates = schedule.recentSequences.length ? schedule.recentSequences : [DEFAULT_SEQUENCE];
  let best: { sequence: Sequence; outages: Interval[]; until: number; need: number; total: number } | null = null;
  for (const sequence of candidates) {
    const assumed = sequence.parts
      .map((p) => ({ start: Math.max(from, anchor + p.offset), end: anchor + p.offset + p.duration }))
      .filter((o) => o.end > o.start);
    const all = mergeIntervals([...outages, ...assumed]);
    const until = Math.max(from + DAY, ...assumed.map((o) => o.end + HOUR));
    const need = makePlan({ ...planInput(snap, all, until), currentSlots: null }).neededSocAt(from);
    const total = sequence.parts.reduce((sum, p) => sum + p.duration, 0);
    const better = !best || need > best.need + 1e-6 || (Math.abs(need - best.need) <= 1e-6 && total > best.total);
    if (better) best = { sequence, outages: all, until, need, total };
  }

  return {
    outages: best!.outages,
    until: best!.until,
    forecastFrom: from,
    assumedLabel: describeSequence(best!.sequence),
    notes,
  };
}

const hoursText = (ms: number) => `${Number((ms / HOUR).toFixed(1))} год`.replace(".", ",");

/** "3,5 год, світло 1 год, 4 год (як 14.12)". */
export function describeSequence(sequence: Sequence): string {
  const parts = sequence.parts.map((p, i) => {
    const prev = sequence.parts[i - 1];
    const gap = prev ? `світло ${hoursText(p.offset - prev.offset - prev.duration)}, ` : "";
    return gap + hoursText(p.duration);
  });
  const date = sequence.source ? ` (як ${kyivDate(sequence.source).slice(5).split("-").reverse().join(".")})` : "";
  return parts.join(", ") + date;
}

/** Нижче цього рівня план не опускає батарею. */
export const floorSoc = (snap: Snapshot) =>
  Math.max(snap.settings?.minSoc ?? config.battery.minSoc, config.battery.emergencySoc ?? 0);

/** Раз на скільки батарея має доходити до 100% (калібрування BMS). */
const CALIBRATE_EVERY_MS = 7 * DAY;
const CALIBRATE_LOW_SOC = 30;

/**
 * Калібрувальний цикл, якщо батарея давно не була повною: з 17:00 віддає енергію
 * в будинок до ~30% (не нижче потрібного для відключень), з 23:00 до 07:00 —
 * заряджається до 100%. Після півночі триває вчорашній цикл.
 */
export function calibrationWindow(snap: Snapshot): CalibrationWindow | null {
  // Без калібрування за історією (або зі старого кешу без цього поля) не знаємо — не чіпаємо.
  const known = snap.calibration?.lastFullAt;
  if (known === undefined && snap.soc < 99) return null;
  const lastFull = snap.soc >= 99 ? snap.now : known!;
  if (lastFull !== null && snap.now - lastFull < CALIBRATE_EVERY_MS) return null;
  const evening = kyivHour(snap.now) < 7 ? addDays(kyivDate(snap.now), -1) : kyivDate(snap.now);
  return {
    dischargeFrom: kyivToEpoch(evening, 17 * 60),
    chargeFrom: kyivToEpoch(evening, 23 * 60),
    chargeUntil: kyivToEpoch(addDays(evening, 1), 7 * 60),
    lowSoc: CALIBRATE_LOW_SOC,
  };
}

function planInput(snap: Snapshot, outages: Interval[], until: number): PlanInput {
  const floor = floorSoc(snap);
  return {
    now: snap.now,
    until,
    soc: snap.soc,
    outages,
    load: (ts) => snap.load(ts) * config.loadMargin + config.idleKw,
    solar: snap.solar,
    battery: { ...config.battery, minSoc: snap.settings?.minSoc ?? config.battery.minSoc },
    reserve: () => floor,
    currentSlots: snap.settings?.touOn ? snap.settings.slots : null,
    calibration: calibrationWindow(snap),
  };
}

export function planFor(snap: Snapshot, look: Outlook = outlook(snap)): Plan {
  return makePlan(planInput(snap, look.outages, look.until));
}
