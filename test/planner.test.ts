import { expect, test } from "bun:test";
import { makePlan, slotAt, type PlanInput } from "../src/planner.ts";
import { HOUR } from "../src/time.ts";

const battery = {
  capacityKwh: 10,
  chargeKw: 2,
  minSoc: 20,
  emergencySoc: 20,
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
  const p = run({ outages: [], battery: { ...battery, emergencySoc: 60 } });
  expect(p.windows[0]!.targetSoc).toBeCloseTo(60);
  expect(p.windows[0]!.gridKwh).toBeCloseTo(3);
});

test("відключення вже триває", () => {
  const p = run({ now: 5 * HOUR, soc: 60 });
  expect(p.planned[0]!.socEnd).toBeCloseTo(30);
});

test("поки світло є, батарея розряджається до цілі, а не тримає заряд", () => {
  const p = run({ soc: 90 });
  // 90% мінус 3 год по 10% = 60% (ціль), далі тримається.
  expect(p.planned[0]!.socStart).toBeCloseTo(60);
  expect(p.windows[0]!.gridKwh).toBeCloseTo(0);
  expect(p.current![0]!.socStart).toBeCloseTo(50);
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
