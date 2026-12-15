import { slotAt, type Goal, type TouSlot } from "./planner.ts";
import { kyivTime, MINUTE } from "./time.ts";

export const SLOTS = 6;
const STEP = 5 * MINUTE;
const DAY_STEPS = (24 * 60) / 5;
/**
 * Таблиця циклічна на 24 год, тож кінець доби наперед збігається за годинником
 * з «зараз» і не може мати свого рівня. Перевіряємо лише найближчі 20 год:
 * решта перерахується, коли той час наблизиться.
 */
const CHECK_STEPS = (20 * 60) / 5;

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

export interface UpdateReason {
  /** unsafe — рівень нижчий за потрібний, писати без затримки. */
  kind: "initial" | "unsafe" | "waste";
  text: string;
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
): UpdateReason | null {
  if (!current?.length) return { kind: "initial", text: "таблиці ще немає" };
  let wasteSteps = 0;
  for (let i = 0; i < Math.min(levels.length, CHECK_STEPS); i++) {
    const want = levels[i];
    if (want == null) continue;
    const ts = now + i * STEP;
    const have = slotAt(current, ts).soc;
    if (have < want) return { kind: "unsafe", text: `о ${kyivTime(ts)} потрібно ${want}%, а стоїть ${have}%` };
    if (have - want >= 10) wasteSteps++;
  }
  if (wasteSteps >= 12) {
    return { kind: "waste", text: `понад ${Math.round((wasteSteps * 5) / 60)} год рівень вищий, ніж потрібно` };
  }
  return null;
}

/** Остання перевірка перед записом: кидає помилку, якщо таблиця підозріла. */
export function validateTable(slots: TouSlot[], minSoc: number): void {
  if (slots.length !== SLOTS) throw new Error(`у таблиці ${slots.length} проміжків замість ${SLOTS}`);
  const times = slots.map((s) => s.time);
  for (const s of slots) {
    const m = s.time.match(/^([01]\d|2[0-3]):([0-5]\d)$/);
    if (!m || Number(m[2]) % 5 !== 0) throw new Error(`некоректний час ${s.time}`);
    if (!Number.isInteger(s.soc) || s.soc < minSoc || s.soc > 100) {
      throw new Error(`рівень ${s.soc}% поза межами ${minSoc}–100%`);
    }
  }
  if (new Set(times).size !== times.length || times.join() !== times.toSorted().join()) {
    throw new Error("час проміжків повторюється або не по порядку");
  }
}

export const sameTable = (a: TouSlot[], b: TouSlot[]) => {
  const key = (t: TouSlot[]) =>
    t.map((s) => `${s.time}=${s.soc}=${s.gridCharge}`).toSorted().join();
  return key(a) === key(b);
};

export const formatTable = (slots: TouSlot[]) =>
  slots
    .map((s, i) => `${s.time}–${slots[(i + 1) % slots.length]!.time}  ${s.soc}%`)
    .join("\n");
