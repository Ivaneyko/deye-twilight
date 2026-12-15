import { addDays, kyivToEpoch } from "./time.ts";

export interface Interval {
  start: number;
  end: number;
}

export interface DaySchedule {
  date: string;
  /** "22:51 14.12.2026", як написало обленерго */
  updatedAt: string | null;
  outages: Interval[];
}

export interface OutageSchedule {
  days: DaySchedule[];
  /** Відключення всіх днів; ті, що переходять через північ, склеєні. */
  outages: Interval[];
  /** До цього моменту графік відомий. */
  knownUntil: number;
}

const URL = "https://api.loe.lviv.ua/api/menus?page=1&type=photo-grafic";

/**
 * Кидає помилку, якщо графік є, але рядок черги не розпізнано:
 * мовчки показати "відключень немає" тут найгірший варіант.
 */
export function parseDay(html: string, group: string): DaySchedule | null {
  const text = html.replace(/<[^>]+>/g, "\n").replace(/&nbsp;/g, " ");
  const day = text.match(/відключень на (\d{2})\.(\d{2})\.(\d{4})/);
  if (!day) return null;
  const date = `${day[3]}-${day[2]}-${day[1]}`;

  const line = text
    .split("\n")
    .map((l) => l.trim())
    .find((l) => l.startsWith(`Група ${group}.`));
  if (!line) throw new Error(`У графіку на ${date} немає групи ${group}`);

  const outages = [...line.matchAll(/з (\d{1,2}):(\d{2}) до (\d{1,2}):(\d{2})/g)].map((m) => ({
    start: kyivToEpoch(date, Number(m[1]) * 60 + Number(m[2])),
    end: kyivToEpoch(date, Number(m[3]) * 60 + Number(m[4])),
  }));
  if (outages.some((o) => o.end <= o.start)) throw new Error(`Некоректний інтервал: "${line}"`);
  if (outages.length === 0 && !/Електроенергія є/i.test(line)) {
    throw new Error(`Не вдалося розпізнати рядок графіка: "${line}"`);
  }

  return { date, updatedAt: text.match(/станом на ([\d:]+ [\d.]+)/)?.[1] ?? null, outages };
}

export function mergeIntervals(list: Interval[]): Interval[] {
  const merged: Interval[] = [];
  for (const next of list.toSorted((a, b) => a.start - b.start)) {
    const last = merged.at(-1);
    if (last && next.start <= last.end) last.end = Math.max(last.end, next.end);
    else merged.push({ ...next });
  }
  return merged;
}

export function buildSchedule(htmls: string[], group: string, today: string): OutageSchedule {
  const byDate = new Map<string, DaySchedule>();
  for (const html of htmls) {
    const day = parseDay(html, group);
    // Після опівночі сайт може ще показувати вчорашній графік.
    if (day && day.date >= today) byDate.set(day.date, day);
  }
  const days = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));

  // Графік відомий лише для неперервних днів, починаючи з сьогодні.
  let knownDate = today;
  while (byDate.has(knownDate)) knownDate = addDays(knownDate, 1);

  return {
    days,
    outages: mergeIntervals(days.flatMap((d) => d.outages)),
    knownUntil: kyivToEpoch(knownDate),
  };
}

export async function fetchSchedule(group: string, today: string): Promise<OutageSchedule> {
  const res = await fetch(URL, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Львівобленерго: HTTP ${res.status}`);
  return buildSchedule(extractHtmls(await res.json()), group, today);
}

interface Menu {
  menuItems?: { name: string; rawHtml?: string | null }[];
}

/** API віддає то Hydra-обгортку, то звичайний масив, незалежно від заголовка Accept. */
export function extractHtmls(body: unknown): string[] {
  const menus = Array.isArray(body)
    ? (body as Menu[])
    : (body as { "hydra:member"?: Menu[] } | null)?.["hydra:member"];
  const items = menus?.flatMap((m) => m.menuItems ?? []);
  if (!items?.length) throw new Error("Львівобленерго: неочікувана відповідь");
  return items.flatMap((i) => (i.name !== "Arhiv" && i.rawHtml ? [i.rawHtml] : []));
}
