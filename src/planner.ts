import type { BatteryConfig } from "./config.ts";
import type { Interval } from "./outages.ts";
import { HOUR, kyivTime, MINUTE } from "./time.ts";
import type { PowerForecast } from "./weather.ts";

const STEP = 5 * MINUTE;
const STEP_H = STEP / HOUR;

export interface PlanInput {
  now: number;
  /** Кінець відомого графіка. */
  until: number;
  soc: number;
  outages: Interval[];
  load: PowerForecast;
  /** Генерація, на яку готові покладатися (вже з поправкою на довіру). */
  solar: PowerForecast;
  battery: BatteryConfig;
  /** Нижня межа (%), поки світло є. */
  reserve: (ts: number) => number;
  /** Поточна таблиця Time of Use; без неї прогноз `current` не рахуємо. */
  currentSlots: TouSlot[] | null;
}

export interface TouSlot {
  /** "HH:MM" */
  time: string;
  soc: number;
  gridCharge: boolean;
}

/** Діє останній проміжок, що вже почався; до першого — останній з учора. */
export function slotAt(slots: TouSlot[], ts: number): TouSlot {
  const sorted = slots.toSorted((a, b) => a.time.localeCompare(b.time));
  const time = kyivTime(ts);
  return sorted.findLast((s) => s.time <= time) ?? sorted.at(-1)!;
}

export interface OutageForecast extends Interval {
  socStart: number;
  socEnd: number;
  /** Коли заряд впаде до мінімуму, якщо впаде до кінця відключення. */
  emptyAt: number | null;
}

export interface GridWindow extends Interval {
  targetSoc: number;
  /** Скільки візьмемо з мережі на заряд, з урахуванням втрат. */
  gridKwh: number;
  chargeStart: number | null;
  chargeEnd: number | null;
}

/** Рівень, який план тримає на кроці; null — відключення. */
export interface Goal {
  ts: number;
  soc: number | null;
}

export interface Plan {
  /** Що буде з поточними налаштуваннями інвертора. */
  current: OutageForecast[] | null;
  planned: OutageForecast[];
  windows: GridWindow[];
  goals: Goal[];
  /** Очікуваний заряд (%) на кожен крок за планом — для графіка. */
  trajectory: { ts: number; soc: number }[];
  /** Скільки треба мати в момент ts, щоб пережити все далі з урахуванням дозаряду. */
  neededSocAt: (ts: number) => number;
}

/**
 * 1. З кінця до початку рахуємо, скільки енергії треба мати в кожен момент,
 *    щоб пережити всі наступні відключення.
 * 2. Симулюємо вперед, заряджаючи в кожному вікні зі світлом до потрібного рівня.
 *
 * Модель інвертора (перевірено за історією): коли світло є, дім усе одно живе від
 * батареї, доки вона не опуститься до рівня, заданого в Time of Use. Нижче нього
 * батарея заряджається від мережі, а на ньому — тримається.
 *
 * Політика плану: поки світло є, батарея тримає рівень, потрібний для наступних
 * відключень, а будинок живиться від мережі. Те, що понад цей рівень (наприклад,
 * від сонця), іде в будинок — це не доведеться купувати. Нижче рівня батарею в
 * будинок не розряджаємо: ці кВт·год довелося б докупити з втратами ~15%.
 */
export function makePlan(input: PlanInput): Plan {
  const { battery: b, now, until } = input;
  const toKwh = (soc: number) => (soc / 100) * b.capacityKwh;
  const toSoc = (kwh: number) => (kwh / b.capacityKwh) * 100;
  const minKwh = toKwh(b.minSoc);

  const steps: { ts: number; outage: Interval | null; net: number }[] = [];
  for (let ts = now; ts < until; ts += STEP) {
    steps.push({
      ts,
      outage: input.outages.find((o) => ts >= o.start && ts < o.end) ?? null,
      net: (input.solar(ts) - input.load(ts)) * STEP_H, // кВт·год за крок
    });
  }

  /** Зміна заряду від сонця та споживання за крок, без участі мережі. */
  const passiveDelta = (s: (typeof steps)[number]) =>
    s.net >= 0 ? s.net * b.chargeEfficiency : s.net / b.dischargeEfficiency;

  // needed[i] — потрібний запас на ПОЧАТКУ кроку i.
  const needed = new Array<number>(steps.length + 1).fill(minKwh);
  const maxStepCharge = b.chargeKw * STEP_H * b.chargeEfficiency;
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i]!;
    const best = s.outage ? passiveDelta(s) : Math.max(passiveDelta(s), maxStepCharge);
    const raw = needed[i + 1]! - best;
    needed[i] = Math.min(b.capacityKwh, Math.max(minKwh, raw));
  }

  const simulate = (mode: "current" | "planned") => {
    const forecasts: OutageForecast[] = [];
    const windows: GridWindow[] = [];
    const goals: Goal[] = [];
    const trajectory: { ts: number; soc: number }[] = [];
    let kwh = toKwh(input.soc);

    for (let i = 0; i < steps.length; ) {
      const { outage } = steps[i]!;
      let end = i;
      while (end < steps.length && steps[end]!.outage === outage) end++;
      const startTs = steps[i]!.ts;
      const endTs = Math.min(steps[end - 1]!.ts + STEP, until);

      if (outage) {
        const f: OutageForecast = {
          // Якщо відключення вже триває, показуємо його справжній початок.
          start: Math.min(startTs, outage.start),
          end: endTs,
          socStart: toSoc(kwh),
          socEnd: 0,
          emptyAt: null,
        };
        for (; i < end; i++) {
          goals.push({ ts: steps[i]!.ts, soc: null });
          trajectory.push({ ts: steps[i]!.ts, soc: toSoc(kwh) });
          const next = kwh + passiveDelta(steps[i]!);
          if (next < minKwh - 1e-6 && passiveDelta(steps[i]!) < 0) f.emptyAt ??= steps[i]!.ts;
          // Нижче мінімуму не розряджаємо, але й не "додаємо" заряд, якщо він уже нижчий.
          kwh = Math.min(b.capacityKwh, next < minKwh ? Math.max(next, Math.min(kwh, minKwh)) : next);
        }
        f.socEnd = toSoc(kwh);
        forecasts.push(f);
        continue;
      }

      const reserveKwh = (ts: number) => toKwh(input.reserve(ts));
      const target = Math.max(needed[end]!, reserveKwh(endTs));
      const w: GridWindow = {
        start: startTs,
        end: endTs,
        targetSoc: toSoc(target),
        gridKwh: 0,
        chargeStart: null,
        chargeEnd: null,
      };
      // Сонце, яке ще прийде в цьому вікні, з мережі не беремо.
      let solarAhead = 0;
      for (let j = i; j < end; j++) solarAhead += Math.max(0, passiveDelta(steps[j]!));
      for (; i < end; i++) {
        const s = steps[i]!;
        const delta = passiveDelta(s);
        solarAhead -= Math.max(0, delta);

        let goal = Math.max(target - solarAhead, reserveKwh(s.ts));
        let charging = true;
        if (mode === "current") {
          const slot = slotAt(input.currentSlots!, s.ts);
          charging = slot.gridCharge;
          goal = Math.max(minKwh, toKwh(slot.soc));
        }
        goals.push({ ts: s.ts, soc: toSoc(goal) });
        trajectory.push({ ts: s.ts, soc: toSoc(kwh) });

        if (delta >= 0) kwh = Math.min(b.capacityKwh, kwh + delta);
        else if (kwh > goal) kwh = Math.max(goal, kwh + delta);
        const add = charging ? Math.min(maxStepCharge - Math.max(0, delta), goal - kwh) : 0;
        if (add > 1e-9) {
          kwh += add;
          w.gridKwh += add / b.chargeEfficiency;
          w.chargeStart ??= s.ts;
          w.chargeEnd = s.ts + STEP;
        }
      }
      windows.push(w);
    }
    trajectory.push({ ts: until, soc: toSoc(kwh) });
    return { forecasts, windows, goals, trajectory };
  };

  const planned = simulate("planned");
  return {
    current: input.currentSlots?.length ? simulate("current").forecasts : null,
    planned: planned.forecasts,
    windows: planned.windows,
    goals: planned.goals,
    trajectory: planned.trajectory,
    neededSocAt: (ts) => toSoc(needed[Math.max(0, Math.min(steps.length, Math.ceil((ts - now) / STEP)))] ?? minKwh),
  };
}
