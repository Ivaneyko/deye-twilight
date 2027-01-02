import { quantize, slotAt, type Goal, type Level, type TouSlot } from "./planner.ts";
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
/** Рівні на можливі відключення звіряємо на коротший час: край таблиці зсувається щозапуску. */
const CHECK_POSSIBLE_STEPS = (12 * 60) / 5;

export { quantize };

const roundLevel = (l: Level): Level => ({ ...l, soc: quantize(l.soc), floor: quantize(l.floor) });
const sameLevel = (a: Level, b: Level) => a.soc === b.soc && a.grid === b.grid;

/**
 * Бажаний рівень на кожен 5-хвилинний крок наступної доби.
 * null — відключення: тоді таблиця ні на що не впливає (перевірено за історією),
 * тож значення можна обрати будь-яке. За межами плану — дозаряд до fallback.
 */
export function desiredLevels(goals: Goal[], now: number, fallback: (ts: number) => number): (Level | null)[] {
  const byTs = new Map(goals.map((g) => [g.ts, g.level]));
  return Array.from({ length: DAY_STEPS }, (_, i) => {
    const ts = now + i * STEP;
    if (!byTs.has(ts)) return roundLevel({ soc: fallback(ts), grid: true, floor: fallback(ts) });
    const level = byTs.get(ts)!;
    return level === null ? null : roundLevel(level);
  });
}

interface Segment {
  start: number;
  len: number;
  level: Level | null;
}

/**
 * Безпечне об'єднання двох сусідніх проміжків в один: жоден не втрачає захисту.
 * Якщо хоч один дозаряджає — разом дозаряджаємо до рівня, не нижчого за обидва
 * «не нижче». Інакше — вищий рівень (тримати сильніше за розряд).
 */
function mergeLevels(a: Level, b: Level): Level {
  const floor = Math.max(a.floor, b.floor);
  if (a.grid || b.grid) {
    const charge = Math.max(...[a, b].filter((l) => l.grid).map((l) => l.soc), floor);
    return { soc: charge, grid: true, floor };
  }
  return { soc: Math.max(a.soc, b.soc), grid: false, floor };
}

/** Наскільки зміниться поведінка, якщо проміжок отримає інший рівень. */
const changeCost = (s: Segment, to: Level) =>
  sameLevel(s.level!, to) ? 0 : s.len * (s.level!.grid !== to.grid ? 100 : Math.abs(s.level!.soc - to.soc));

/** Стискає добовий план у 6 проміжків, не послаблюючи жодного захисту. */
export function buildTable(levels: (Level | null)[], now: number): TouSlot[] {
  const segs: Segment[] = [];
  levels.forEach((level, i) => {
    const last = segs.at(-1);
    const same = last && (last.level === null ? level === null : level !== null && sameLevel(last.level, level));
    if (same) {
      last.len++;
      if (last.level && level) last.level.floor = Math.max(last.level.floor, level.floor);
    } else segs.push({ start: i, len: 1, level: level && { ...level } });
  });

  // Під час відключення ставимо рівень наступного вікна зі світлом:
  // якщо світло дадуть раніше, інвертор одразу почне готуватися до нього.
  if (!segs.some((s) => s.level !== null)) throw new Error("У плані немає жодного кроку зі світлом");
  segs.forEach((s, i) => {
    for (let k = 1; s.level === null && k <= segs.length; k++) {
      const next = segs[(i + k) % segs.length]!;
      if (next.level !== null) s.level = { ...next.level };
    }
  });

  const merge = (i: number) => {
    const j = (i + 1) % segs.length;
    const a = segs[i]!;
    a.level = mergeLevels(a.level!, segs[j]!.level!);
    a.len += segs[j]!.len;
    segs.splice(j, 1);
  };
  // Таблиця циклічна: останній проміжок триває до першого наступного дня.
  for (let i = 0; i < segs.length && segs.length > 1; ) {
    if (sameLevel(segs[i]!.level!, segs[(i + 1) % segs.length]!.level!)) merge(i);
    else i++;
  }

  while (segs.length > SLOTS) {
    let best = 0;
    let bestCost = Infinity;
    for (let i = 0; i < segs.length; i++) {
      const a = segs[i]!;
      const b = segs[(i + 1) % segs.length]!;
      const m = mergeLevels(a.level!, b.level!);
      const cost = changeCost(a, m) + changeCost(b, m);
      if (cost < bestCost) [best, bestCost] = [i, cost];
    }
    merge(best);
  }

  // Deye чекає рівно 6 проміжків: доповнюємо, ділячи найдовший навпіл.
  while (segs.length < SLOTS) {
    const i = segs.reduce((m, s, k) => (s.len > segs[m]!.len ? k : m), 0);
    const s = segs[i]!;
    const half = Math.floor(s.len / 2);
    segs.splice(i + 1, 0, { start: (s.start + half) % DAY_STEPS, len: s.len - half, level: { ...s.level! } });
    s.len = half;
  }

  return segs
    .map((s) => ({ time: kyivTime(now + s.start * STEP), soc: s.level!.soc, gridCharge: s.level!.grid }))
    .sort((a, b) => a.time.localeCompare(b.time));
}

export interface UpdateReason {
  /** unsafe — заряд може опинитися нижче потрібного, писати без затримки. */
  kind: "initial" | "unsafe" | "waste";
  text: string;
}

/**
 * Чи варто переписувати таблицю:
 * - unsafe: з поточною таблицею заряд опуститься нижче потрібного, або треба дозаряд, а його немає;
 * - waste: понад годину таблиця поводиться не так, як план (зайвий розряд чи заряд);
 *   для рівнів готовності без графіка — лише коли таблиця щонайменше на 15% вища понад 3 год.
 * socAt — прогноз заряду з поточною таблицею: низький рівень у таблиці не страшний,
 * якщо батарея до нього не встигне розрядитися (напр. 100% за пів години до 35% не сяде).
 */
export function updateReason(
  current: TouSlot[] | null,
  levels: (Level | null)[],
  now: number,
  socAt?: ((ts: number) => number | undefined) | null,
): UpdateReason | null {
  if (!current?.length) return { kind: "initial", text: "таблиці ще немає" };
  // Рівні готовності (possible) без графіка дрейфують на крок між запусками:
  // там переписуємо лише за справжньої нестачі, а дрібні розбіжності — не привід.
  let firmSteps = 0;
  let readySteps = 0;
  const firmRun = new Run();
  const readyRun = new Run();
  for (let i = 0; i < Math.min(levels.length, CHECK_STEPS); i++) {
    const want = levels[i];
    if (!want || (want.possible && i >= CHECK_POSSIBLE_STEPS)) continue;
    const ts = now + i * STEP;
    const slot = slotAt(current, ts);
    const expected = socAt?.(ts);
    if (want.possible) {
      const n = want.floor;
      const low = n - slot.soc >= 10;
      if ((low || !slot.gridCharge) && (expected === undefined || expected < n - 5)) {
        const text = low
          ? `з ${kyivTime(ts)} таблиця тримає ${slot.soc}%, а треба ${n}%`
          : `з ${kyivTime(ts)} таблиця не дозаряджає від мережі${expected === undefined ? "" : `: буде ~${Math.round(expected)}%`}, а треба ${n}%`;
        return { kind: "unsafe", text };
      }
      if (slot.soc - n >= 15) {
        readySteps++;
        readyRun.add(ts, slot, "", n);
      }
      continue;
    }
    if (slot.soc < want.floor && (expected === undefined || expected < want.floor - 0.5)) {
      const was = expected === undefined ? "" : ` (з поточною таблицею буде ~${Math.round(expected)}%)`;
      return { kind: "unsafe", text: `о ${kyivTime(ts)} заряд опуститься нижче потрібних ${want.floor}%${was}` };
    }
    if (want.grid && !(slot.gridCharge && slot.soc >= want.soc)) {
      return { kind: "unsafe", text: `о ${kyivTime(ts)} треба дозарядити до ${want.soc}%` };
    }
    if (slot.soc !== want.soc || slot.gridCharge !== want.grid) {
      firmSteps++;
      firmRun.add(ts, slot, `${want.soc}|${want.grid}`, want.soc, want.grid);
    }
  }
  if (firmSteps >= 12) {
    const r = firmRun.longest();
    const wanted = slotLabel({ time: "", soc: r.want, gridCharge: r.grid });
    return { kind: "waste", text: `з ${kyivTime(r.from)} до ${kyivTime(r.to)} у таблиці «${slotLabel(r.slot)}», а треба «${wanted}»` };
  }
  if (readySteps >= 36) {
    const r = readyRun.longest();
    return {
      kind: "waste",
      text: `з ${kyivTime(r.from)} до ${kyivTime(r.to)} у таблиці «${slotLabel(r.slot)}», а треба «не нижче ${r.maxWant}%»`,
    };
  }
  return null;
}

/**
 * Найдовша послідовність підряд кроків з тим самим проміжком таблиці й тим самим бажаним
 * рівнем (key), щоб «а треба …» в тексті було правдою для всього названого часу.
 */
class Run {
  private best: { from: number; to: number; slot: TouSlot; key: string; want: number; grid: boolean; maxWant: number } | null = null;
  private cur: NonNullable<Run["best"]> | null = null;
  private count = 0;
  private bestCount = 0;

  add(ts: number, slot: TouSlot, key: string, want: number, grid = true) {
    const c = this.cur;
    if (c && c.to === ts && c.key === key && c.slot.time === slot.time && c.slot.soc === slot.soc && c.slot.gridCharge === slot.gridCharge) {
      c.to = ts + STEP;
      c.maxWant = Math.max(c.maxWant, want);
      this.count++;
    } else {
      this.cur = { from: ts, to: ts + STEP, slot, key, want, grid, maxWant: want };
      this.count = 1;
    }
    if (this.count > this.bestCount) {
      this.bestCount = this.count;
      this.best = this.cur!;
    }
  }

  longest() {
    return this.best!;
  }
}

/** Чи поводяться дві таблиці майже однаково найближчі 20 год (різниця менша за годину). */
export function behavesSame(a: TouSlot[], b: TouSlot[], now: number): boolean {
  let different = 0;
  for (let i = 0; i < CHECK_STEPS; i++) {
    const [x, y] = [slotAt(a, now + i * STEP), slotAt(b, now + i * STEP)];
    if (x.soc !== y.soc || x.gridCharge !== y.gridCharge) different++;
  }
  return different < 12;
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
  const key = (t: TouSlot[]) => t.map((s) => `${s.time}=${s.soc}=${s.gridCharge}`).toSorted().join();
  return key(a) === key(b);
};

/** Що робить проміжок, людською мовою. */
export const slotLabel = (s: TouSlot) =>
  s.gridCharge ? `не нижче ${s.soc}%` : s.soc >= 100 ? "тримати заряд" : `віддати в будинок до ${s.soc}%`;

export const formatTable = (slots: TouSlot[]) =>
  slots.map((s, i) => `${s.time}–${slots[(i + 1) % slots.length]!.time}  ${slotLabel(s)}`).join("\n");
