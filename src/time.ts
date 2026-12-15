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

function kyivParts(ts: number) {
  const p = Object.fromEntries(parts.formatToParts(ts).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour), minute: Number(p.minute) };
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
