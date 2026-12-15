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
  /** Найдовше заплановане відключення черги за останні тижні, годин (з архіву обленерго). */
  longestRecentHours: number | null;
}

/** Скільки днів архіву брати для оцінки тривалості відключень. */
const HISTORY_DAYS = 21;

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

/** "22:51 14.12.2026" -> "2026-12-14 22:51", щоб версії можна було порівнювати. */
const sortableUpdate = (value: string | null) =>
  value?.replace(/(\d+):(\d+) (\d+)\.(\d+)\.(\d+)/, "$5-$4-$3 $1:$2") ?? "";

/**
 * Найдовше відключення в останніх версіях графіків за останні дні.
 * Відключення через північ склеюються, тож 20:00–02:00 рахується як 6 год.
 */
export function longestRecentOutage(htmls: string[], group: string, today: string): number | null {
  const from = addDays(today, -HISTORY_DAYS);
  const latest = new Map<string, DaySchedule>();
  for (const html of htmls) {
    let day: DaySchedule | null;
    try {
      day = parseDay(html, group);
    } catch {
      continue; // старі формати й графіки без нашої черги
    }
    if (!day || day.date < from || day.date > today) continue;
    const prev = latest.get(day.date);
    if (!prev || sortableUpdate(day.updatedAt) >= sortableUpdate(prev.updatedAt)) latest.set(day.date, day);
  }
  const merged = mergeIntervals([...latest.values()].flatMap((d) => d.outages));
  if (!merged.length) return null;
  return Math.max(...merged.map((o) => (o.end - o.start) / 3600_000));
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

export function buildSchedule(
  htmls: string[],
  group: string,
  today: string,
  archive: string[] = [],
): OutageSchedule {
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
    longestRecentHours: longestRecentOutage([...archive, ...htmls], group, today),
  };
}

export async function fetchSchedule(group: string, today: string): Promise<OutageSchedule> {
  const res = await fetch(URL, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Львівобленерго: HTTP ${res.status}`);
  const body = await res.json();
  return buildSchedule(extractHtmls(body), group, today, extractArchive(body, today));
}

interface MenuItem {
  name: string;
  rawHtml?: string | null;
  children?: MenuItem[];
}

interface Menu {
  menuItems?: MenuItem[];
}

const menusOf = (body: unknown): Menu[] | undefined =>
  Array.isArray(body) ? (body as Menu[]) : (body as { "hydra:member"?: Menu[] } | null)?.["hydra:member"];

/** Графіки з архіву за останні дні (назва: "Графік передано 22:10 14.12.2026"). */
export function extractArchive(body: unknown, today: string): string[] {
  const from = addDays(today, -HISTORY_DAYS - 1);
  const archive = menusOf(body)?.flatMap((m) => m.menuItems ?? []).find((i) => i.name === "Arhiv");
  return (archive?.children ?? []).flatMap((c) => {
    const m = c.name.match(/(\d{2})\.(\d{2})\.(\d{4})/);
    const date = m ? `${m[3]}-${m[2]}-${m[1]}` : "";
    return date >= from && c.rawHtml ? [c.rawHtml] : [];
  });
}

/** API віддає то Hydra-обгортку, то звичайний масив, незалежно від заголовка Accept. */
export function extractHtmls(body: unknown): string[] {
  const menus = menusOf(body);
  const items = menus?.flatMap((m) => m.menuItems ?? []);
  if (!items?.length) throw new Error("Львівобленерго: неочікувана відповідь");
  return items.flatMap((i) => (i.name !== "Arhiv" && i.rawHtml ? [i.rawHtml] : []));
}
