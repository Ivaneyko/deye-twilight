import { expect, test } from "bun:test";
import { hourlyLoadProfile, parseTimestamp, profileForecast } from "../src/deye.ts";
import { kyivToEpoch } from "../src/time.ts";

test("час у різних форматах", () => {
  const ms = 1_711_108_284_000;
  for (const v of [1711108284, "1711108284", 1711108284.0, ms, new Date(ms).toISOString()]) {
    expect(parseTimestamp(v)).toBe(ms);
  }
  expect(parseTimestamp(null)).toBeNull();
});

test("профіль споживання по годинах", () => {
  const at = (d: string, h: number) => kyivToEpoch(d, h * 60);
  const f = profileForecast(hourlyLoadProfile([
    { ts: at("2026-12-10", 19), loadKw: 1 },
    { ts: at("2026-12-11", 19), loadKw: 3 },
    { ts: at("2026-12-11", 3), loadKw: 0.5 },
  ]));
  expect(f(at("2026-12-15", 19))).toBe(2);
  expect(f(at("2026-12-15", 3))).toBe(0.5);
  expect(f(at("2026-12-15", 12))).toBe(1.5);
});
