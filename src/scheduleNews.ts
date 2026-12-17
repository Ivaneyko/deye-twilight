import { clock } from "./format.ts";
import type { DaySchedule, Interval } from "./outages.ts";
import { addDays, kyivDate } from "./time.ts";
import { duration } from "./words.ts";

/** Ключ стану: дні й відключення, без часу оновлення (він змінюється й без змін графіка). */
export const scheduleKeyOf = (days: DaySchedule[]) => JSON.stringify(days.map((d) => [d.date, d.outages]));

const parseKey = (key: string): Map<string, Interval[]> | null => {
  try {
    return new Map(JSON.parse(key) as [string, Interval[]][]);
  } catch {
    return null;
  }
};

const MONTHS = ["січня", "лютого", "березня", "квітня", "травня", "червня", "липня", "серпня", "вересня", "жовтня", "листопада", "грудня"];

/** "Сьогодні, 17 грудня", "Завтра, 18 грудня", "19 грудня". */
function dayTitle(date: string, today: string): string {
  const [, month, dom] = date.split("-").map(Number) as [number, number, number];
  const name = `${dom} ${MONTHS[month - 1]}`;
  if (date === today) return `Сьогодні, ${name}`;
  if (date === addDays(today, 1)) return `Завтра, ${name}`;
  return name;
}

const span = (o: Interval) => `${clock(o.start)}–${clock(o.end, true)} · ${duration(o.end - o.start)}`;
const total = (list: Interval[]) => list.reduce((sum, o) => sum + o.end - o.start, 0);
const same = (a: Interval, b: Interval) => a.start === b.start && a.end === b.end;
const without = (from: Interval[], other: Interval[]) => from.filter((o) => !other.some((x) => same(o, x)));

/** Відключення дня: скасовані перекреслені, решта як є, за часом. */
function daySection(title: string, outages: Interval[], before: Interval[] | null): string {
  const removed = before ? without(before, outages) : [];
  const rows = [
    ...outages.map((o) => ({ o, text: `🔴 ${span(o)}` })),
    ...removed.map((o) => ({ o, text: `<s>🔴 ${span(o)}</s>` })),
  ].sort((a, b) => a.o.start - b.o.start);
  const lines = [`<b>${title}:</b>`, ...rows.map((r) => r.text)];
  if (!outages.length) lines.push("✅ Без відключень");
  else if (before && total(before) !== total(outages)) {
    lines.push(`Всього відключень: ${duration(total(outages))} замість ${duration(total(before))}`);
  } else lines.push(`Всього відключень: ${duration(total(outages))}`);
  return lines.join("\n");
}

/** Що попереду: світла немає зараз, наступне відключення або жодного. */
function nextLine(days: DaySchedule[], now: number, today: string): string {
  const next = days.flatMap((d) => d.outages).find((o) => o.end > now);
  if (!next) return "✅ Відключень попереду немає";
  if (next.start <= now) return `⚡ Зараз відключення, світло буде о ${clock(next.end, true)}`;
  const date = kyivDate(next.start);
  const dayWord = date === today ? "" : date === addDays(today, 1) ? "завтра " : `${date.slice(8)}.${date.slice(5, 7)} `;
  return `⏳ Наступне відключення ${dayWord}о ${clock(next.start)}`;
}

/**
 * Повідомлення (розмітка Telegram HTML) про графік, коли він змінився: зачеплені дні
 * цілком, скасовані відключення перекреслені. Повідомляємо, лише коли змінилося те,
 * що ще попереду; зміни в минулих відключеннях не варті повідомлення. null — нема про що.
 */
export function scheduleNews(prevKey: string | null, days: DaySchedule[], now: number, group: string): string | null {
  const today = kyivDate(now);
  const upcoming = (outages: Interval[]) => outages.filter((o) => o.end > now);
  const prev = prevKey === null ? null : parseKey(prevKey);

  const sections: string[] = [];
  for (const d of days) {
    const before = prev?.get(d.date) ?? null;
    if (prev && before) {
      const was = upcoming(before);
      const current = upcoming(d.outages);
      if (!without(was, current).length && !without(current, was).length) continue;
    }
    const title = prev && !before ? `${dayTitle(d.date, today)} (новий графік)` : dayTitle(d.date, today);
    sections.push(daySection(title, d.outages, before));
  }
  for (const date of prev?.keys() ?? []) {
    if (date >= today && !days.some((d) => d.date === date)) {
      sections.push(`<b>${dayTitle(date, today)}:</b>\nГрафік прибрали з сайту, чекаю новий.`);
    }
  }
  if (!sections.length) return null;

  const header = prev ? `📅 <b>Зміни в графіку для групи ${group}</b>` : `📅 <b>Графік для групи ${group}</b>`;
  return [`${header}\n${nextLine(days, now, today)}`, ...sections].join("\n\n");
}
