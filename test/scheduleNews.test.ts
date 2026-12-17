import { expect, test } from "bun:test";
import type { DaySchedule } from "../src/outages.ts";
import { scheduleKeyOf, scheduleNews } from "../src/scheduleNews.ts";
import { kyivToEpoch } from "../src/time.ts";

const at = (date: string, h: number, m = 0) => kyivToEpoch(date, h * 60 + m);
const out = (date: string, from: [number, number], to: [number, number]) => ({
  start: at(date, ...from),
  end: at(date, ...to),
});
const dayOf = (date: string, outages: ReturnType<typeof out>[]): DaySchedule => ({ date, updatedAt: null, outages });

const morning = out("2026-12-16", [10, 0], [13, 0]);
const evening = out("2026-12-16", [16, 30], [20, 0]);
const now = at("2026-12-16", 16, 15);

test("скасували вечірнє відключення: перекреслене, всього замість", () => {
  const prev = scheduleKeyOf([dayOf("2026-12-16", [morning, evening])]);
  expect(scheduleNews(prev, [dayOf("2026-12-16", [morning])], now, "2.2")).toBe(
    [
      "📅 <b>Зміни в графіку для групи 2.2</b>",
      "✅ Відключень попереду немає",
      "",
      "<b>Сьогодні, 16 грудня:</b>",
      "🔴 10:00–13:00 · 3 год",
      "<s>🔴 16:30–20:00 · 3 год 30 хв</s>",
      "Всього відключень: 3 год замість 6 год 30 хв",
    ].join("\n"),
  );
});

test("поточне відключення скоротили: наступне — нове", () => {
  const was = out("2026-12-17", [6, 0], [10, 0]);
  const shorter = out("2026-12-17", [8, 0], [10, 0]);
  const msg = scheduleNews(scheduleKeyOf([dayOf("2026-12-17", [was])]), [dayOf("2026-12-17", [shorter])], at("2026-12-17", 6, 12), "2.2");
  expect(msg).toContain("⏳ Наступне відключення о 08:00");
  expect(msg).toContain("<s>🔴 06:00–10:00 · 4 год</s>\n🔴 08:00–10:00 · 2 год");
  expect(msg).toContain("Всього відключень: 2 год замість 4 год");
});

test("зміна лише в минулому відключенні — мовчимо", () => {
  const prev = scheduleKeyOf([dayOf("2026-12-16", [out("2026-12-16", [10, 0], [14, 0]), evening])]);
  expect(scheduleNews(prev, [dayOf("2026-12-16", [morning, evening])], now, "2.2")).toBeNull();
});

test("з'явився графік на завтра: лише новий день", () => {
  const prev = scheduleKeyOf([dayOf("2026-12-16", [morning])]);
  const tomorrow = dayOf("2026-12-17", [out("2026-12-17", [8, 0], [11, 0])]);
  const msg = scheduleNews(prev, [dayOf("2026-12-16", [morning]), tomorrow], now, "2.2");
  expect(msg).toContain("⏳ Наступне відключення завтра о 08:00");
  expect(msg).toContain("<b>Завтра, 17 грудня (новий графік):</b>\n🔴 08:00–11:00 · 3 год\nВсього відключень: 3 год");
  expect(msg).not.toContain("Сьогодні");
});

test("зараз відключення", () => {
  const prev = scheduleKeyOf([dayOf("2026-12-16", [])]);
  expect(scheduleNews(prev, [dayOf("2026-12-16", [out("2026-12-16", [16, 0], [18, 0])])], now, "2.2")).toContain(
    "⚡ Зараз відключення, світло буде о 18:00",
  );
});

test("графік на завтра прибрали; вчорашній день, що зник опівночі, не згадуємо", () => {
  const prev = scheduleKeyOf([dayOf("2026-12-15", []), dayOf("2026-12-16", [evening]), dayOf("2026-12-17", [])]);
  const msg = scheduleNews(prev, [dayOf("2026-12-16", [evening])], now, "2.2");
  expect(msg).toContain("<b>Завтра, 17 грудня:</b>\nГрафік прибрали з сайту, чекаю новий.");
  expect(msg).not.toContain("15 грудня");
});

test("перший запуск: весь графік", () => {
  const msg = scheduleNews(null, [dayOf("2026-12-16", [morning, evening])], now, "2.2");
  expect(msg).toStartWith("📅 <b>Графік для групи 2.2</b>\n⏳ Наступне відключення о 16:30");
  expect(scheduleNews(null, [], now, "2.2")).toBeNull();
});
