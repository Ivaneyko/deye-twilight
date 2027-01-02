import type { BatteryConfig } from "./config.ts";
import type { Interval } from "./outages.ts";
import { HOUR, kyivTime, MINUTE } from "./time.ts";
import type { PowerForecast } from "./weather.ts";

const STEP = 5 * MINUTE;
const STEP_H = STEP / HOUR;

/** Рівень для таблиці: кратний 5% і з округленням угору, щоб не недозаряджати. */
export const quantize = (soc: number) => Math.min(100, Math.ceil((soc - 1e-6) / 5) * 5);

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
  /** Скільки кВт·год понад прогноз може знадобитися на відключення (пораховано з історії). */
  extraKwh?: (start: number, end: number) => number;
  /** Рівні округлено так, як їх триматиме інвертор (кратно 5%): прогноз збігається з дійсністю. */
  tableLevels?: boolean;
  /**
   * З цього моменту графіка немає: відключення може початися будь-коли й піти
   * за будь-якою з послідовностей (зсуви від його початку).
   */
  unknown?: { from: number; sequences: { offset: number; duration: number }[][] };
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

/**
 * Що план хоче від інвертора на кроці, у термінах Time of Use:
 * - grid=true, soc=X — дозарядити від мережі до X (і не розряджати нижче);
 * - grid=false, soc=100 — тримати заряд: не віддавати в будинок, сонце дозаряджає;
 * - grid=false, soc=X<100 — віддавати в будинок до X; нижче будинок живе від мережі.
 * floor — нижче цього заряд не можна опускати (потрібен для відключень попереду).
 */
export interface Level {
  soc: number;
  grid: boolean;
  floor: number;
  /** Рівень на випадок відключення, якого в графіку немає. */
  possible?: boolean;
}

/** Рівень на кроці; null — відключення (таблиця тоді ні на що не впливає). */
export interface Goal {
  ts: number;
  level: Level | null;
}

export interface Plan {
  /** Що буде з поточними налаштуваннями інвертора. */
  current: OutageForecast[] | null;
  /** Заряд (%) у момент ts з поточними налаштуваннями інвертора. */
  currentSocAt: ((ts: number) => number | undefined) | null;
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
 * Політика плану: мережа — лише коли без неї не обійтися. Будинок живе від сонця
 * й батареї; батарея віддає все понад те, що потрібно на відключення попереду, якщо
 * рахувати лише сонце (без дозаряду від мережі). Тоді не буває кола мережа → батарея →
 * будинок (~17% втрат): розряджаємо лише те, що до відключень не знадобиться.
 * Від мережі дозаряджаємо, лише коли сонця не вистачить на відключення попереду.
 */
export function makePlan(input: PlanInput): Plan {
  const { battery: b, now, until } = input;
  const toKwh = (soc: number) => (soc / 100) * b.capacityKwh;
  const toSoc = (kwh: number) => (kwh / b.capacityKwh) * 100;
  const minKwh = toKwh(b.minSoc);
  /** Скільки має лишатися за прогнозом на кінець відключення, щоб вистачило і в найважчий день. */
  const endKwh = (start: number, end: number) =>
    Math.min(b.capacityKwh, minKwh + (input.extraKwh?.(start, end) ?? 0) / b.dischargeEfficiency);
  const level = (kwh: number) => (input.tableLevels ? toKwh(quantize(toSoc(kwh))) : kwh);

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

  // Для останнього кроку відключення — з чим треба вийти з нього; для решти кроків обмеження немає.
  const exitKwh = steps.map(({ outage }, i) =>
    outage && steps[i + 1]?.outage !== outage ? endKwh(Math.max(now, outage.start), outage.end) : minKwh,
  );

  // needed[i] — потрібний запас на ПОЧАТКУ кроку i.
  const needed = new Array<number>(steps.length + 1).fill(minKwh);
  const maxStepCharge = b.chargeKw * STEP_H * b.chargeEfficiency;
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i]!;
    const best = s.outage ? passiveDelta(s) : Math.max(passiveDelta(s), maxStepCharge);
    const raw = Math.max(needed[i + 1]!, exitKwh[i]!) - best;
    needed[i] = Math.min(b.capacityKwh, Math.max(minKwh, raw));
  }
  // keep[i] — те саме, але без дозаряду від мережі: поки світло є, батарея лише тримає
  // заряд (будинок від мережі) і бере сонячний лишок. Що понад keep — можна віддати в
  // будинок одразу: до відключень воно не знадобиться й дозаряджати від мережі не доведеться.
  const keep = new Array<number>(steps.length + 1).fill(minKwh);
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i]!;
    const delta = s.outage ? passiveDelta(s) : Math.max(0, passiveDelta(s));
    keep[i] = Math.min(b.capacityKwh, Math.max(minKwh, Math.max(keep[i + 1]!, exitKwh[i]!) - delta));
  }

  // Графіка немає, а світло є: батарея має весь час бути готова до відключення, що почнеться
  // просто зараз, а не лише о `unknown.from`. Інакше після півночі вона живила б будинок
  // і до справжнього відключення спорожніла б.
  const ready = new Map<number, number>();
  if (input.unknown) {
    const { from, sequences } = input.unknown;
    const deltas = new Map<number, number>();
    const deltaAt = (ts: number) => {
      let d = deltas.get(ts);
      if (d === undefined) {
        d = passiveDelta({ ts, outage: null, net: (input.solar(ts) - input.load(ts)) * STEP_H });
        deltas.set(ts, d);
      }
      return d;
    };
    const needAt = (start: number, parts: { offset: number; duration: number }[]) => {
      let need = minKwh;
      const last = parts.at(-1);
      if (!last) return need;
      for (let t = last.offset + last.duration - STEP; t >= 0; t -= STEP) {
        const dark = parts.find((p) => t >= p.offset && t < p.offset + p.duration);
        if (dark && t + STEP >= dark.offset + dark.duration) {
          need = Math.max(need, endKwh(start + dark.offset, start + dark.offset + dark.duration));
        }
        const d = deltaAt(start + t);
        need = Math.min(b.capacityKwh, Math.max(minKwh, need - (dark ? d : Math.max(d, maxStepCharge))));
      }
      return need;
    };
    let next = minKwh;
    for (const { ts } of steps.toReversed()) {
      if (ts < from) break;
      // Якщо згодом знадобиться більше, починаємо дозаряд завчасно.
      next = Math.max(next - maxStepCharge, ...sequences.map((parts) => needAt(ts, parts)));
      ready.set(ts, next);
    }
  }
  const withReady = (goals: Goal[]): Goal[] =>
    goals.map((g) => {
      const held = ready.get(g.ts);
      // Готовність не скасовує вищої нижньої межі (напр. /full — до 100%).
      const reserve = toKwh(input.reserve(g.ts));
      const kwh = held === undefined ? undefined : Math.max(held, reserve);
      // Таблиця добова: остання година доби наперед за годинником сусідить із «зараз»,
      // і при стисканні проміжків її рівень потрапив би на сьогодні. Він перерахується, коли той час наблизиться.
      if (kwh !== undefined && g.ts >= now + 23 * HOUR) return { ts: g.ts, level: null };
      if (kwh === undefined) return g;
      // Піднята нижня межа (/full, постійний запас), що перевищує готовність, — тверда, без допуску.
      const possible = held! > reserve || reserve <= minKwh;
      return { ts: g.ts, level: { soc: toSoc(level(kwh)), grid: true, floor: toSoc(kwh), ...(possible && { possible }) } };
    });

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
          goals.push({ ts: steps[i]!.ts, level: null });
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
      const target = level(Math.max(needed[end]!, reserveKwh(endTs)));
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

        let goal: number;
        let charging: boolean;
        const floor = Math.max(needed[i]!, reserveKwh(s.ts));
        if (mode === "current") {
          const slot = slotAt(input.currentSlots!, s.ts);
          charging = slot.gridCharge;
          goal = Math.max(minKwh, toKwh(slot.soc));
        } else {
          const want = Math.max(target - solarAhead, reserveKwh(s.ts));
          charging = kwh < want - 1e-6;
          // Інакше — віддавати в будинок те, що до відключень не знадобиться.
          goal = level(charging ? want : Math.max(keep[i]!, reserveKwh(s.ts)));
        }
        goals.push({ ts: s.ts, level: { soc: toSoc(goal), grid: charging, floor: toSoc(floor) } });
        trajectory.push({ ts: s.ts, soc: toSoc(kwh) });

        if (delta >= 0) kwh = Math.min(b.capacityKwh, kwh + delta);
        else if (kwh > goal) kwh = Math.max(goal, kwh + delta);
        const add = charging ? Math.min(maxStepCharge - Math.max(0, delta), goal - kwh) : 0;
        if (add > 1e-9) {
          w.targetSoc = Math.max(w.targetSoc, toSoc(goal));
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
  const current = input.currentSlots?.length ? simulate("current") : null;
  const currentSoc = current && new Map(current.trajectory.map((t) => [t.ts, t.soc]));
  return {
    current: current?.forecasts ?? null,
    currentSocAt: currentSoc && ((ts) => currentSoc.get(ts)),
    planned: planned.forecasts,
    windows: planned.windows,
    goals: withReady(planned.goals),
    trajectory: planned.trajectory,
    neededSocAt: (ts) => toSoc(needed[Math.max(0, Math.min(steps.length, Math.ceil((ts - now) / STEP)))] ?? minKwh),
  };
}
