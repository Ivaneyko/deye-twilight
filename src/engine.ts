import { config } from "./config.ts";
import { Deye, hourlyLoadProfile, profileForecast, type InverterSettings } from "./deye.ts";
import { fetchSchedule, type Interval, type OutageSchedule } from "./outages.ts";
import { makePlan, type Plan } from "./planner.ts";
import { addDays, kyivDate, MINUTE } from "./time.ts";
import { fetchSolarForecast, type PowerForecast } from "./weather.ts";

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

export async function fetchSolarSafe(warnings: string[]): Promise<PowerForecast> {
  return fetchSolarForecast().catch((e: Error) => {
    warnings.push(`Без прогнозу сонця (${e.message}), рахую, що його не буде`);
    return () => 0;
  });
}

export async function snapshot(
  cachedProfile: { date: string; kw: number[] } | null = null,
): Promise<Snapshot> {
  const now = Math.floor(Date.now() / (5 * MINUTE)) * 5 * MINUTE;
  const today = kyivDate(now);
  const warnings: string[] = [];
  const deye = await Deye.connect();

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

/** Відключення, у яких враховано фактичну наявність світла. */
export function effectiveOutages(snap: Snapshot): { outages: Interval[]; note: string | null } {
  const { now, gridOn } = snap;
  const ongoing = snap.schedule.outages.find((o) => now >= o.start && now < o.end);
  if (gridOn === true && ongoing) {
    // Світло дали раніше або відключення скасували: решту цього вікна не чекаємо.
    return {
      outages: snap.schedule.outages.filter((o) => o !== ongoing),
      note: "За графіком зараз відключення, але світло є: рахую, що його вже дали.",
    };
  }
  if (gridOn === false && !ongoing) {
    return {
      outages: snap.schedule.outages,
      note: "Світла немає поза графіком. План рахує, що воно є, тож не покладайся на нього.",
    };
  }
  return { outages: snap.schedule.outages, note: null };
}

export function planFor(snap: Snapshot, outages: Interval[]): Plan {
  return makePlan({
    now: snap.now,
    until: snap.schedule.knownUntil,
    soc: snap.soc,
    outages,
    load: (ts) => snap.load(ts) * config.loadMargin + config.idleKw,
    solar: (ts) => snap.solar(ts) * config.solar.trust,
    battery: { ...config.battery, minSoc: snap.settings?.minSoc ?? config.battery.minSoc },
    currentSlots: snap.settings?.touOn ? snap.settings.slots : null,
  });
}
