import { config } from "./config.ts";
import { Deye, hourlyLoadProfile, profileForecast, type InverterSettings } from "./deye.ts";
import { fetchSchedule, mergeIntervals, type Interval, type OutageSchedule } from "./outages.ts";
import { makePlan, type Plan } from "./planner.ts";
import { addDays, kyivDate, MINUTE } from "./time.ts";
import { fetchSolarForecast, type PowerForecast } from "./weather.ts";

const DAY = 24 * 3600_000;
const HOUR = 3600_000;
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
  load: PowerForecast;
  solar: PowerForecast;
  /** Профіль споживання, щоб не тягнути тиждень історії щоразу. */
  loadProfile: { date: string; kw: number[] } | null;
  warnings: string[];
}

export interface Cache {
  loadProfile?: { date: string; kw: number[] } | null;
}

export async function fetchSolarSafe(warnings: string[]): Promise<PowerForecast> {
  return fetchSolarForecast().catch((e: Error) => {
    warnings.push(`Без прогнозу сонця (${e.message}), рахую, що його не буде`);
    return () => 0;
  });
}

export async function snapshot(cache: Cache = {}): Promise<Snapshot> {
  const now = Math.floor(Date.now() / (5 * MINUTE)) * 5 * MINUTE;
  const today = kyivDate(now);
  const warnings: string[] = [];
  const deye = await Deye.connect();

  const cachedProfile = cache.loadProfile ?? null;
  const profileTask =
    cachedProfile?.date === today
      ? Promise.resolve(cachedProfile)
      : deye
          .loadSamples(Array.from({ length: 7 }, (_, i) => addDays(today, -i - 1)))
          .then((samples) => ({ date: today, kw: hourlyLoadProfile(samples) }));

  const [current, loadProfile, settings, schedule, solar] = await Promise.all([
    deye.now(),
    profileTask,
    deye.settings().catch((e: Error) => {
      warnings.push(`Не вдалося прочитати налаштування інвертора: ${e.message}`);
      return null;
    }),
    fetchSchedule(config.outageGroup, today),
    fetchSolarSafe(warnings),
  ]);

  return {
    now,
    soc: current.soc,
    loadKwNow: current.loadKw,
    solarKwNow: current.solarKw,
    gridOn: current.gridOn,
    stale: !current.updatedAt || now - current.updatedAt > 30 * MINUTE,
    settings,
    schedule,
    load: profileForecast(loadProfile.kw),
    solar,
    loadProfile,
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
    solar: (ts) => snap.solar(ts) * config.solar.trust,
    battery: { ...config.battery, minSoc: snap.settings?.minSoc ?? config.battery.minSoc },
    reserve: () => floor,
    currentSlots: snap.settings?.touOn ? snap.settings.slots : null,
  });
}
