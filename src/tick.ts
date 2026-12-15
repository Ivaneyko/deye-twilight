import { config } from "./config.ts";
import { floorSoc, outlook, planFor, type Snapshot } from "./engine.ts";
import { clock, day, pct, range } from "./format.ts";
import type { State } from "./state.ts";
import { buildTable, desiredLevels, formatTable, updateReason } from "./tou.ts";

const DAY = 24 * 3600_000;

/**
 * Один крок автоматики: план -> таблиця Time of Use -> повідомлення.
 * Чиста функція над знімком і станом, щоб її можна було тестувати.
 * Пробний режим: таблицю лише пропонуємо, в інвертор нічого не пишемо.
 */
export function tick(
  snap: Snapshot,
  state: State,
  paused = false,
): { state: State; messages: string[] } {
  const next: State = structuredClone(state);
  next.loadProfile = snap.loadProfile;
  const messages: string[] = [];
  const once = (key: string, text: string) => {
    if (next.alerts[key]) return;
    next.alerts[key] = snap.now;
    messages.push(text);
  };

  // Графік черги змінився.
  const scheduleKey = JSON.stringify(snap.schedule.days.map((d) => [d.date, d.outages]));
  if (scheduleKey !== next.scheduleKey) {
    const lines = snap.schedule.days.map((d) => {
      const list = d.outages.map((o) => `${clock(o.start)}–${clock(o.end, true)}`).join(", ");
      return `${day(d.outages[0]?.start ?? snap.now)}: ${list || "без відключень"}`;
    });
    if (next.scheduleKey !== null || lines.length) {
      messages.push(`📅 Графік черги ${config.outageGroup}:\n${lines.join("\n") || "ще не опубліковано"}`);
    }
    next.scheduleKey = scheduleKey;
  }

  const look = outlook(snap);
  if (snap.gridOn === false && look.notes.some((n) => n.includes("поза графіком"))) {
    once(`unscheduled:${Math.floor(snap.now / 3600_000)}`, "⚡ Світла немає поза графіком.");
  }
  if (snap.stale) once(`stale:${Math.floor(snap.now / 3600_000)}`, "📡 Дані інвертора застарілі: перевір інтернет або стік");
  if (snap.schedule.knownUntil <= snap.now) {
    once(`noschedule:${day(snap.now)}`, `📅 Графіка на сьогодні немає: заряджаю лише до мінімуму ${pct(floorSoc(snap))}.`);
  }
  const plan = planFor(snap, look);
  const label = (start: number) => (look.forecastFrom !== null && start >= look.forecastFrom ? " (можливе)" : "");

  for (const f of plan.planned) {
    if (f.emptyAt) {
      once(
        `short:${f.start}`,
        `🔴 Не вистачить навіть із зарядом: відключення ${range(f.start, f.end)}${label(f.start)}, ` +
          `батарея скінчиться о ${clock(f.emptyAt)}. Зменш споживання.`,
      );
    }
  }

  // На паузі сповіщення лишаються, а таблицю не чіпаємо.
  const levels = desiredLevels(plan.goals, snap.now, () => floorSoc(snap));
  const reason = paused ? null : updateReason(next.table, levels, snap.now);
  if (reason) {
    const table = buildTable(levels, snap.now);
    next.table = table;
    const forecast = plan.planned
      .map((f) => `${range(f.start, f.end)}${label(f.start)}: ${pct(f.socStart)} → ${pct(f.socEnd)} ${f.emptyAt ? "✗" : "✓"}`)
      .join("\n");
    messages.push(
      `🔋 ПРОБНИЙ РЕЖИМ — в інвертор нічого не записано.\nЗаписав би таку таблицю:\n${formatTable(table)}\n` +
        `Причина: ${reason}\nЗараз ${pct(snap.soc)}.` +
        (forecast ? `\n\nВідключення:\n${forecast}` : "") +
        (look.forecastFrom !== null && plan.planned.some((f) => f.start >= look.forecastFrom!)
          ? `\n(можливе — графіка ще немає, готуюся до відключення до ${look.assumedHours} год одразу після відомого графіка)`
          : ""),
    );
  }

  for (const [key, at] of Object.entries(next.alerts)) {
    if (snap.now - at > 3 * DAY) delete next.alerts[key];
  }
  return { state: next, messages };
}

/** Помилки повідомляємо не частіше ніж раз на годину, якщо текст той самий. */
export function errorMessage(state: State, error: Error, now: number): string | null {
  const same = state.lastError?.message === error.message;
  if (same && now - state.lastError!.at < 3600_000) return null;
  state.lastError = { message: error.message, at: now };
  return `⚠️ Помилка автоматики: ${error.message}`;
}
