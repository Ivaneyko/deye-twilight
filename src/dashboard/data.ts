import type { Sample } from "../calibration.ts";
import { config } from "../config.ts";
import { Deye, type DayEnergy } from "../deye.ts";
import { outlook, planFor, snapshot, type Outlook, type Snapshot } from "../engine.ts";
import type { Plan } from "../planner.ts";
import { defaultStore, type State } from "../state.ts";
import { addDays, kyivDate } from "../time.ts";

export interface DashboardData {
  snap: Snapshot;
  look: Outlook;
  plan: Plan | null;
  /** Фактичні заміри за останню добу. */
  history: Sample[];
  days: DayEnergy[];
  state: State;
  paused: boolean;
  live: boolean;
}

export async function loadDashboard(): Promise<DashboardData> {
  const store = defaultStore();
  const [state, paused, fullUntil] = await Promise.all([store.load(), store.isPaused(), store.fullUntil()]);
  const snap = await snapshot(state, { readSettings: false, fullUntil });
  const today = kyivDate(snap.now);
  const deye = await Deye.connect();
  const [samples, days] = await Promise.all([
    deye.samples([addDays(today, -1), today]),
    deye.dailyEnergy(addDays(today, -29), addDays(today, 1)),
  ]);
  const look = outlook(snap);
  return {
    snap,
    look,
    plan: snap.schedule.knownUntil > snap.now || look.outages.length ? planFor(snap, look) : null,
    history: samples.filter((s) => s.ts >= snap.now - 24 * 3600_000),
    days,
    state,
    paused,
    live: config.live,
  };
}
