import { expect, test } from "bun:test";
import { parseTimestamp } from "../src/deye.ts";

test("час у різних форматах", () => {
  const ms = 1_711_108_284_000;
  for (const v of [1711108284, "1711108284", 1711108284.0, ms, new Date(ms).toISOString()]) {
    expect(parseTimestamp(v)).toBe(ms);
  }
  expect(parseTimestamp(null)).toBeNull();
});
