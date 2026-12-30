/** Весь час у проєкті — epoch ms. Київський час потрібен лише на вході та виході. */
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;

const parts = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Kyiv",
  hourCycle: "h23",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

/**
 * Intl повільний, а план питає годину для тих самих моментів тисячі разів за запуск.
 * Київський зсув кратний хвилині, тож кешуємо по хвилинах.
 */
const cache = new Map<number, { date: string; hour: number; minute: number }>();

function kyivParts(ts: number) {
  const key = Math.floor(ts / MINUTE);
  let hit = cache.get(key);
  if (!hit) {
    const p = Object.fromEntries(parts.formatToParts(key * MINUTE).map((x) => [x.type, x.value]));
    hit = { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: Number(p.minute) };
    if (cache.size > 100_000) cache.clear();
    cache.set(key, hit);
  }
  return hit;
}

export const kyivDate = (ts: number) => kyivParts(ts).date;
export const kyivHour = (ts: number) => kyivParts(ts).hour;

export function kyivTime(ts: number): string {
  const { hour, minute } = kyivParts(ts);
  return `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
}

/** Настінний київський час -> epoch ms. Хвилини можуть бути 1440 (24:00). */
export function kyivToEpoch(date: string, minutes = 0): number {
  const wall = Date.parse(`${date}T00:00:00Z`) + minutes * MINUTE;
  const offsetAt = (ts: number) => {
    const p = kyivParts(ts);
    return Date.parse(`${p.date}T00:00:00Z`) + (p.hour * 60 + p.minute) * MINUTE - ts;
  };
  const guess = wall - offsetAt(wall);
  return wall - offsetAt(guess);
}

/** Зсув календарної дати, незалежний від переходу на літній час. */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 24 * HOUR).toISOString().slice(0, 10);
}
