import { expect, test } from "bun:test";
import { duration, runtimeMs } from "../src/words.ts";

test("тривалість звичною мовою", () => {
  expect(duration(35 * 60_000)).toBe("35 хв");
  expect(duration(2 * 3600_000)).toBe("2 год");
  expect(duration(135 * 60_000)).toBe("2 год 15 хв");
  expect(duration(30 * 3600_000)).toBe("понад добу");
  expect(duration(-5)).toBe("0 хв");
});

test("на скільки вистачить батареї", () => {
  // (58 - 25)% × 16 кВт·год × 0,97 ≈ 5,12 кВт·год при 0,5 + 0,025 кВт ≈ 9,75 год
  expect(runtimeMs(58, 25, 0.5) / 3600_000).toBeCloseTo(9.75, 1);
  expect(runtimeMs(20, 25, 0.5)).toBe(0);
});
