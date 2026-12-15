import { slotAt, type Goal, type TouSlot } from "./planner.ts";
import { kyivTime, MINUTE } from "./time.ts";

export const SLOTS = 6;
const STEP = 5 * MINUTE;
const DAY_STEPS = (24 * 60) / 5;

/** Рівень для таблиці: кратний 5% і з округленням угору, щоб не недозаряджати. */
export const quantize = (soc: number) => Math.min(100, Math.ceil((soc - 1e-6) / 5) * 5);

/**
 * Бажаний рівень на кожен 5-хвилинний крок наступної доби.
 * null — відключення: тоді таблиця ні на що не впливає (перевірено за історією),
 * тож значення можна обрати будь-яке. За межами плану — fallback.
 */
export function desiredLevels(
  goals: Goal[],
  now: number,
  fallback: (ts: number) => number,
): (number | null)[] {
  const byTs = new Map(goals.map((g) => [g.ts, g.soc]));
  return Array.from({ length: DAY_STEPS }, (_, i) => {
    const ts = now + i * STEP;
    if (!byTs.has(ts)) return quantize(fallback(ts)); // поза відомим графіком
    const soc = byTs.get(ts)!;
    return soc === null ? null : quantize(soc);
  });
}

interface Segment {
  start: number;
  len: number;
  soc: number | null;
}

/** Стискає добовий план у 6 проміжків, не опускаючи жодного рівня нижче потрібного. */
export function buildTable(levels: (number | null)[], now: number): TouSlot[] {
  let segs: Segment[] = [];
  levels.forEach((soc, i) => {
    const last = segs.at(-1);
    if (last && last.soc === soc) last.len++;
    else segs.push({ start: i, len: 1, soc });
  });

  // Під час відключення ставимо рівень наступного вікна зі світлом:
  // якщо світло дадуть раніше, інвертор одразу почне готуватися до нього.
  const known = segs.filter((s) => s.soc !== null);
  if (!known.length) throw new Error("У плані немає жодного кроку зі світлом");
  segs.forEach((s, i) => {
    if (s.soc !== null) return;
    for (let k = 1; k <= segs.length; k++) {
      const next = segs[(i + k) % segs.length]!;
      if (next.soc !== null) {
        s.soc = next.soc;
        break;
      }
    }
  });

  const merge = (i: number) => {
    const j = (i + 1) % segs.length;
    const a = segs[i]!;
    a.len += segs[j]!.len;
    a.soc = Math.max(a.soc!, segs[j]!.soc!);
    segs.splice(j, 1);
  };
  // Таблиця циклічна: останній проміжок триває до першого наступного дня.
  for (let i = 0; i < segs.length && segs.length > 1; ) {
    if (segs[i]!.soc === segs[(i + 1) % segs.length]!.soc) merge(i);
    else i++;
  }

  while (segs.length > SLOTS) {
    let best = 0;
    let bestCost = Infinity;
    for (let i = 0; i < segs.length; i++) {
      const a = segs[i]!;
      const b = segs[(i + 1) % segs.length]!;
      const top = Math.max(a.soc!, b.soc!);
      const cost = a.len * (top - a.soc!) + b.len * (top - b.soc!);
      if (cost < bestCost) [best, bestCost] = [i, cost];
    }
    merge(best);
  }

  // Deye чекає рівно 6 проміжків: доповнюємо, ділячи найдовший навпіл.
  while (segs.length < SLOTS) {
    const i = segs.reduce((m, s, k) => (s.len > segs[m]!.len ? k : m), 0);
    const s = segs[i]!;
    const half = Math.floor(s.len / 2);
    segs.splice(i + 1, 0, { start: (s.start + half) % DAY_STEPS, len: s.len - half, soc: s.soc });
    s.len = half;
  }

  return segs
    .map((s) => ({ time: kyivTime(now + s.start * STEP), soc: s.soc!, gridCharge: true }))
    .sort((a, b) => a.time.localeCompare(b.time));
}

/**
 * Чи варто переписувати таблицю. Причина, якщо так:
 * - десь рівень нижчий за потрібний (небезпечно);
 * - або понад годину він вищий на 10+ пунктів (зайві гроші).
 */
export function updateReason(
  current: TouSlot[] | null,
  levels: (number | null)[],
  now: number,
): string | null {
  if (!current?.length) return "таблиці ще немає";
  let wasteSteps = 0;
  for (let i = 0; i < levels.length; i++) {
    const want = levels[i];
    if (want == null) continue;
    const ts = now + i * STEP;
    const have = slotAt(current, ts).soc;
    if (have < want) return `о ${kyivTime(ts)} потрібно ${want}%, а стоїть ${have}%`;
    if (have - want >= 10) wasteSteps++;
  }
  if (wasteSteps >= 12) return `понад ${Math.round((wasteSteps * 5) / 60)} год зайвого заряду`;
  return null;
}

export const formatTable = (slots: TouSlot[]) =>
  slots
    .map((s, i) => `${s.time}–${slots[(i + 1) % slots.length]!.time}  ${s.soc}%`)
    .join("\n");
