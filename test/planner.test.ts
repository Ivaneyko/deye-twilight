import { expect, test } from "bun:test";
import { makePlan, slotAt, type PlanInput } from "../src/planner.ts";
import { HOUR } from "../src/time.ts";

const battery = {
  capacityKwh: 10,
  chargeKw: 2,
  minSoc: 20,
  emergencySoc: null,
  fallbackEmergencySoc: 20,
  chargeEfficiency: 1,
  dischargeEfficiency: 1,
};
const run = (over: Partial<PlanInput>) =>
  makePlan({
    now: 0,
    until: 10 * HOUR,
    soc: 30,
    outages: [{ start: 4 * HOUR, end: 8 * HOUR }],
    load: () => 1,
    solar: () => 0,
    battery,
    reserve: () => 20,
    currentSlots: [{ time: "00:00", soc: 20, gridCharge: false }],
    ...over,
  });

test("дозаряджає рівно стільки, щоб закінчити на мінімумі", () => {
  const p = run({});
  expect(p.current![0]!.emptyAt).toBe(4 * HOUR);
  expect(p.planned[0]!.emptyAt).toBeNull();
  expect(p.planned[0]!.socStart).toBeCloseTo(60);
  expect(p.planned[0]!.socEnd).toBeCloseTo(20);
  expect(p.windows[0]!.gridKwh).toBeCloseTo(3);
  expect(p.windows[0]!.chargeEnd).toBeCloseTo(1.5 * HOUR);
});

test("коротка пауза: готується до другого відключення ще перед першим", () => {
  const p = run({
    outages: [
      { start: 4 * HOUR, end: 6 * HOUR },
      { start: 7 * HOUR, end: 10 * HOUR },
    ],
  });
  // Друге потребує 50%, за годину паузи додамо лише 20%, тож перше має скінчитися на 30%.
  expect(p.planned[0]!.socStart).toBeCloseTo(50);
  expect(p.planned[1]!.socEnd).toBeCloseTo(20);
  expect(p.planned.every((f) => f.emptyAt === null)).toBe(true);
});

test("чесно каже, коли заряду не вистачить навіть із планом", () => {
  const p = run({ load: () => 4 });
  expect(p.planned[0]!.emptyAt).not.toBeNull();
});

test("не бере з мережі те, що дасть сонце до відключення", () => {
  const p = run({ solar: (ts) => (ts < 4 * HOUR ? 2 : 0) });
  expect(p.windows[0]!.gridKwh).toBeCloseTo(0);
  expect(p.planned[0]!.emptyAt).toBeNull();
});

test("тримає аварійний запас навіть без відключень", () => {
  const p = run({ outages: [], reserve: () => 60 });
  expect(p.windows[0]!.targetSoc).toBeCloseTo(60);
  expect(p.windows[0]!.gridKwh).toBeCloseTo(3);
});

test("відключення вже триває", () => {
  const p = run({ now: 5 * HOUR, soc: 60 });
  expect(p.planned[0]!.socEnd).toBeCloseTo(30);
});

test("поки світло є, батарея віддає в будинок лише те, що не знадобиться на відключення", () => {
  const p = run({ soc: 90 });
  // На відключення треба 20% + 4 год по 10% = 60%; решту 30% — у будинок замість мережі.
  expect(p.goals[0]!.level!.grid).toBe(false);
  expect(p.goals[0]!.level!.soc).toBeCloseTo(60);
  expect(p.planned[0]!.socStart).toBeCloseTo(60);
  expect(p.planned[0]!.socEnd).toBeCloseTo(20);
  expect(p.windows[0]!.gridKwh).toBeCloseTo(0);
});

test("сонячний лишок перед відключенням: розряджає глибше, сонце дозарядить", () => {
  // 0–2 год сонце дає на 2 кВт більше за споживання: +4 кВт·год до відключення.
  const p = run({ soc: 90, solar: (ts) => (ts < 2 * HOUR ? 3 : 0) });
  expect(p.goals[0]!.level!.grid).toBe(false);
  expect(p.goals[0]!.level!.soc).toBeCloseTo(20);
  expect(p.planned[0]!.emptyAt).toBeNull();
  expect(p.windows[0]!.gridKwh).toBeCloseTo(0);
});

test("від мережі дозаряджає лише до потрібного, після відключень — віддає в будинок", () => {
  const p = run({ soc: 30 });
  expect(p.planned[0]!.socStart).toBeCloseTo(60);
  expect(p.goals[0]!.level).toMatchObject({ grid: true });
  expect(p.goals.at(-1)!.level!.grid).toBe(false);
  expect(p.goals.at(-1)!.level!.soc).toBeCloseTo(20);
});

test("рівень, якого чекає сонце, з мережі не набирає", () => {
  // Відключення о 4:00 потребує 60%; 2 год сонця з надлишком 1 кВт дадуть 20%.
  const p = run({ soc: 20, solar: (ts) => (ts >= 2 * HOUR && ts < 4 * HOUR ? 2 : 0) });
  expect(p.windows[0]!.gridKwh).toBeCloseTo(2);
  expect(p.planned[0]!.socStart).toBeCloseTo(60);
});

test("поточний режим заряджає лише у своє вікно", () => {
  // now = 0 — це 03:00 за Києвом (1970), вікно 04:00–06:00.
  const p = run({ 
    currentSlots: [
      { time: "04:00", soc: 100, gridCharge: true },
      { time: "06:00", soc: 20, gridCharge: true },
    ],
  });
  // 30 -> 20 -> +2 год по 20% = 60 -> година розряду = 50
  expect(p.current![0]!.socStart).toBeCloseTo(50);
});

test("до першого проміжку діє останній вчорашній", () => {
  const slots = [
    { time: "01:00", soc: 35, gridCharge: true },
    { time: "21:00", soc: 90, gridCharge: true },
  ];
  const at = (iso: string) => slotAt(slots, Date.parse(iso)).soc;
  expect(at("2026-12-14T22:30:00Z")).toBe(90); // 00:30 за Києвом
  expect(at("2026-12-14T23:00:00Z")).toBe(35); // 01:00
});

test("на кінець відключення лишається запас, порахований з історії", () => {
  const now = Date.UTC(2026, 11, 15, 12);
  const H = 3600_000;
  const p = makePlan({
    now, until: now + 12 * H, soc: 25, outages: [{ start: now + 6 * H, end: now + 10 * H }],
    load: () => 0.5, solar: () => 0, reserve: () => 25, currentSlots: null, extraKwh: () => 0.776, tableLevels: true,
    battery: { capacityKwh: 16, chargeKw: 1.87, minSoc: 25, emergencySoc: null, chargeEfficiency: 0.855, dischargeEfficiency: 0.97 },
  });
  expect(p.planned[0]!.socStart).toBeCloseTo(45);
  expect(p.planned[0]!.socEnd).toBeGreaterThanOrEqual(30);
  // Після відключення запас уже не потрібен: від мережі його не добираємо.
  expect(p.windows.at(-1)!.gridKwh).toBe(0);
});

test("готовність без графіка: possible, крім межі 100% (/full)", () => {
  const unknown = { from: 0, sequences: [[{ offset: 0, duration: 4 * HOUR }]] };
  const base = { outages: [], unknown, tableLevels: true, soc: 60 };
  const low = run({ ...base, reserve: () => 20 });
  expect(low.goals.some((g) => g.level?.possible === true)).toBe(true);
  // Постійний запас нижче 100%, навіть вищий за готовність, — з допуском.
  expect(run({ ...base, reserve: () => 60 }).goals.some((g) => g.level?.possible === true)).toBe(true);
  // /full: межа 100% — рівень жорсткий, без possible.
  const full = run({ ...base, reserve: () => 100 });
  const levels = full.goals.filter((g) => g.level).map((g) => g.level!);
  expect(levels.length).toBeGreaterThan(0);
  expect(levels.every((l) => !l.possible && l.floor === 100)).toBe(true);
});
