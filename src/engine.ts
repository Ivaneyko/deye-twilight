import { calibrate, extraLoadKwh, HISTORY_DAYS, profileForecast, todaySolarFactor, type Calibration } from "./calibration.ts";
import { config } from "./config.ts";
import { Deye, type InverterSettings } from "./deye.ts";
import { fetchSchedule, mergeIntervals, type Interval, type OutageSchedule, type Sequence } from "./outages.ts";
import { makePlan, type Plan, type PlanInput } from "./planner.ts";
import { clock } from "./format.ts";
import { addDays, HOUR, kyivDate, kyivToEpoch, MINUTE } from "./time.ts";
import { fetchPastSolarForecasts, fetchSolarForecast, type PowerForecast } from "./weather.ts";

const DAY = 24 * HOUR;
/** Якщо архів графіків недоступний: одне відключення на 4 год. */
const DEFAULT_SEQUENCE: Sequence = { source: 0, parts: [{ offset: 0, duration: 4 * HOUR }] };

export interface Snapshot {
  now: number;
  soc: number;
  loadKwNow: number | null;
  solarKwNow: number | null;
  /** Плюс — з мережі, мінус — у мережу. */
  gridKwNow: number | null;
  /** Плюс — батарея розряджається, мінус — заряджається. */
  batteryKwNow: number | null;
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
  /** До цього моменту власник попросив зарядити до 100% (/full). */
  fullUntil?: number | null;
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
  fullUntil?: number | null;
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

export async function snapshot(cache: Cache = {}, { readSettings = true, fullUntil = null }: SnapshotOptions = {}): Promise<Snapshot> {
  const now = Math.floor(Date.now() / (5 * MINUTE)) * 5 * MINUTE;
  const today = kyivDate(now);
  const warnings: string[] = [];
  const deye = await Deye.connect();

  const calibrationTask =
    cache.calibration?.date === today && cache.calibration.history
      ? Promise.resolve(cache.calibration)
      : loadCalibration(deye, today, warnings);

  const [current, calibration, settings, schedule, potential] = await Promise.all([
    deye.now(),
    calibrationTask,
    !readSettings && cache.settings && Date.now() - cache.settings.at < SETTINGS_FRESH_MS
      ? Promise.resolve(cache.settings.value)
      : deye.settings().catch((e: Error) => {
          // Стік виконує команди по черзі й буває зайнятий («Order is sending»): один невдалий
          // запуск — не біда, наступний прочитає. Кажемо, лише якщо не читається понад годину.
          if (!cache.settings || Date.now() - cache.settings.at > HOUR) {
            warnings.push(`Не вдалося прочитати налаштування інвертора: ${e.message}`);
          }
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
    gridKwNow: current.gridKw,
    batteryKwNow: current.batteryKw,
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
    fullUntil,
  };
}

export interface Outlook {
  /** Відомі відключення плюс прогнозні на день, графіка якого ще немає. */
  outages: Interval[];
  /** До цього моменту рахуємо план (щонайменше доба наперед). */
  until: number;
  /** З цього моменту відключення — можливе, а не з графіка. */
  forecastFrom: number | null;
  /** Недавні послідовності: будь-яка з них може початися, коли графіка немає. */
  sequences: Sequence[];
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
/** Після відключення світло дають із запізненням, переважно на 5–10 хв. Стільки чекаємо, перш ніж бити тривогу. */
export const LATE_GRACE_MS = 20 * MINUTE;

/** Відключення за графіком, що вже скінчилося, а світла досі немає (найсвіжіше). */
export function overdueOutage(snap: Snapshot): Interval | undefined {
  if (snap.gridOn !== false) return undefined;
  const { now, schedule } = snap;
  if (schedule.outages.some((o) => now >= o.start && now < o.end)) return undefined;
  return schedule.outages.filter((o) => o.end <= now).at(-1);
}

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
    const late = overdueOutage(snap);
    if (late && now - late.end < LATE_GRACE_MS) {
      notes.push(`Світло мали дати о ${clock(late.end, true)}, ще немає: зазвичай дають протягом 5–10 хв.`);
    } else {
      notes.push("Світла немає поза графіком. План рахує, що воно є, тож не покладайся на нього.");
    }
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
    sequences: candidates,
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

/** Чи діє ще прохання /full зарядити до 100%. */
export const fullChargeActive = (snap: Snapshot) => snap.fullUntil != null && snap.now < snap.fullUntil && snap.soc < 100;

/** Нижче цього рівня план не опускає батарею. */
export const floorSoc = (snap: Snapshot) =>
  Math.max(snap.settings?.minSoc ?? config.battery.minSoc, config.battery.emergencySoc ?? 0);

function planInput(snap: Snapshot, outages: Interval[], until: number): PlanInput {
  const floor = floorSoc(snap);
  const load: PowerForecast = (ts) => snap.load(ts) * config.loadMargin + config.idleKw;
  const extras = new Map<string, number>();
  // Найважчий такий самий проміжок з історії, плюс час, на який світло може запізнитися.
  const extraKwh = (start: number, end: number) => {
    const key = `${start}-${end}`;
    let kwh = extras.get(key);
    if (kwh === undefined) {
      const history = snap.calibration?.history;
      const late = (load(end) * LATE_GRACE_MS) / HOUR;
      kwh = late + (history ? extraLoadKwh(history, (ts) => load(ts) - config.idleKw, start, end) : 0);
      extras.set(key, kwh);
    }
    return kwh;
  };
  return {
    now: snap.now,
    until,
    soc: snap.soc,
    outages,
    load,
    solar: snap.solar,
    battery: { ...config.battery, minSoc: snap.settings?.minSoc ?? config.battery.minSoc },
    // /full: до 100% від мережі, поки не зарядиться або не мине термін.
    reserve: (ts) => (fullChargeActive(snap) && ts < snap.fullUntil! ? 100 : floor),
    currentSlots: snap.settings?.touOn ? snap.settings.slots : null,
    extraKwh,
    tableLevels: true,
  };
}

export function planFor(snap: Snapshot, look: Outlook = outlook(snap)): Plan {
  return makePlan({
    ...planInput(snap, look.outages, look.until),
    unknown: look.forecastFrom === null ? undefined : { from: look.forecastFrom, sequences: look.sequences.map((s) => s.parts) },
  });
}
