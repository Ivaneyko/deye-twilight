import { beforeAll, expect, test } from "bun:test";
import { handleCommand } from "../src/bot.ts";
import { dashboardToken, verifyDashboardToken } from "../src/dashboard/auth.ts";
import { renderDashboard, renderDenied } from "../src/dashboard/render.ts";
import type { DashboardData } from "../src/dashboard/data.ts";
import { emptyState } from "../src/state.ts";
import { kyivToEpoch } from "../src/time.ts";
import { makePlan } from "../src/planner.ts";

beforeAll(() => {
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
});

test("посилання: діє до терміну, підробка й прострочені — ні", () => {
  const now = 1_800_000_000_000;
  const token = dashboardToken(now + 1000 * 60);
  expect(verifyDashboardToken(token, now)).toBe(true);
  expect(verifyDashboardToken(token, now + 1000 * 61)).toBe(false);
  expect(verifyDashboardToken(token.slice(0, -1) + (token.endsWith("A") ? "B" : "A"), now)).toBe(false);
  expect(verifyDashboardToken("zzzzzz." + token.split(".")[1], now)).toBe(false);
  expect(verifyDashboardToken(null, now)).toBe(false);
  expect(verifyDashboardToken("бла", now)).toBe(false);
  process.env.TELEGRAM_BOT_TOKEN = "other-token"; // перевипущений токен анулює посилання
  expect(verifyDashboardToken(token, now)).toBe(false);
  process.env.TELEGRAM_BOT_TOKEN = "test-token";
});

test("/dashboard дає робоче посилання", async () => {
  const now = Date.now();
  const store = { load: async () => emptyState(), save: async () => {}, isPaused: async () => false, fullUntil: async () => null, setFullUntil: async () => {}, setPaused: async () => {}, firstSeenToday: async () => true };
  const text = await handleCommand("/dashboard", {
    store, snapshot: async () => { throw new Error("не потрібно"); }, live: true,
    baseUrl: "https://example.vercel.app", now: () => now,
  });
  const url = new URL(text.split("\n")[1]!);
  expect(url.origin + url.pathname).toBe("https://example.vercel.app/api/dashboard");
  expect(verifyDashboardToken(url.searchParams.get("t"), now)).toBe(true);
});

test("сторінка рендериться з даними й екранує текст", () => {
  const now = kyivToEpoch("2026-12-15", 10 * 60);
  const outage = { start: kyivToEpoch("2026-12-15", 12 * 60 + 30), end: kyivToEpoch("2026-12-15", 15 * 60) };
  const battery = { capacityKwh: 16, chargeKw: 1.87, minSoc: 25, emergencySoc: null, chargeEfficiency: 0.855, dischargeEfficiency: 0.97 };
  const plan = makePlan({ now, until: now + 24 * 3600_000, soc: 50, outages: [outage], load: () => 0.5, solar: () => 0, battery, reserve: () => 25, currentSlots: null });
  const data = {
    snap: {
      now, soc: 50, loadKwNow: 0.5, solarKwNow: 0.1, gridKwNow: null, batteryKwNow: null, solarTodayKwh: null, gridOn: true, stale: false, settings: null,
      schedule: { days: [], outages: [outage], knownUntil: kyivToEpoch("2026-12-16"), recentSequences: [] },
      load: () => 0.5, solar: () => 0, solarFactorToday: 0.13, calibration: null, warnings: [],
    },
    look: { outages: [outage], until: now + 24 * 3600_000, forecastFrom: kyivToEpoch("2026-12-16"), sequences: [], assumedLabel: "4,5 год", notes: [] },
    plan,
    history: [{ ts: now - 3600_000, loadKw: 0.4, solarKw: 0, soc: 52 }, { ts: now, loadKw: 0.5, solarKw: 0, soc: 50 }],
    days: [{ date: "2026-12-14", consumptionKwh: 12, purchaseKwh: 4.4, generationKwh: 0.6 }],
    state: { ...emptyState(), log: [{ at: now, kind: "write" as const, text: "<script>x</script>" }] },
    paused: false,
    live: true,
  } satisfies DashboardData;
  const html = renderDashboard(data);
  expect(html).toContain("Наступне відключення 15.12 12:30–15:00");
  expect(html).toContain("&lt;script&gt;x&lt;/script&gt;");
  expect(html).not.toContain("<script>x</script>");
  expect(html).toContain("19 грн"); // 4,4 кВт·год × 4,32
  expect(renderDenied()).toContain("/dashboard");
});
