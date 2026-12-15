import { config } from "./config.ts";
import { floorSoc, outlook, planFor, type Snapshot } from "./engine.ts";
import { clock, day, pct, range } from "./format.ts";
import type { TouSlot } from "./planner.ts";
import { duration } from "./words.ts";

const REMIND_BEFORE_MS = 45 * 60_000;
import type { State } from "./state.ts";
import { buildTable, desiredLevels, formatTable, updateReason } from "./tou.ts";

const DAY = 24 * 3600_000;

export interface TickOptions {
  paused?: boolean;
  /** Писати в інвертор (інакше пробний режим). */
  live?: boolean;
}

export interface TickResult {
  state: State;
  messages: string[];
  /** Повідомлення для всіх (власник і глядачі): нагадування перед відключенням. */
  broadcast: string[];
  /** Що записати в інвертор; запис і повідомлення про нього робить run.ts. */
  write: { table: TouSlot[]; summary: string; reason: string } | null;
}

/**
 * Один крок автоматики: план -> таблиця Time of Use -> рішення й повідомлення.
 * Чиста функція над знімком і станом, щоб її можна було тестувати.
 */
export function tick(snap: Snapshot, state: State, options: TickOptions = {}): TickResult {
  const { paused = false, live = false } = options;
  const next: State = structuredClone(state);
  next.calibration = snap.calibration;
  if (snap.settings) next.settings = { at: snap.now, value: snap.settings };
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

  // Попередження (не прочитали інвертор, немає прогнозу) — те саме не частіше разу на годину.
  for (const warning of snap.warnings) once(`warn:${warning}:${Math.floor(snap.now / 3600_000)}`, `⚠️ ${warning}`);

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

  // Нагадування за 30–45 хв (запуск може зсунутися в межах свого 15-хв вікна).
  const broadcast: string[] = [];
  for (const f of plan.planned) {
    if (look.forecastFrom !== null && f.start >= look.forecastFrom) continue; // лише за графіком
    const left = f.start - snap.now;
    const key = `remind:${f.start}`;
    if (left <= 0 || left > REMIND_BEFORE_MS || next.alerts[key]) continue;
    next.alerts[key] = snap.now;
    broadcast.push(
      `⏳ Через ${duration(left)}, о ${clock(f.start)}, вимкнуть світло до ${clock(f.end, true)}.\n` +
        (f.emptyAt
          ? `🔴 Батареї (${pct(snap.soc)}) вистачить лише до ${clock(f.emptyAt)}. ` +
            "Під час відключення не вмикайте бойлер, індукцію й обігрівачі."
          : `Батарея ${pct(snap.soc)}, на кінець буде ~${pct(f.socEnd)} — вистачить ✅`),
    );
  }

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
  // Наживо порівнюємо з тим, що справді стоїть в інверторі.
  const current = live ? (snap.settings?.slots ?? null) : next.table;
  let write: TickResult["write"] = null;
  const canCompare = !live || snap.settings !== null;
  const reason = paused || !canCompare ? null : updateReason(current, levels, snap.now);
  const lastWrite = next.writes.at(-1) ?? 0;
  const tooSoon = live && reason?.kind !== "unsafe" && snap.now - lastWrite < config.minWriteGapMs;

  if (live && snap.settings && !snap.settings.touOn) {
    once(`touoff:${day(snap.now)}`, "⚠️ Time of Use в інверторі вимкнено: автоматика нічого не записує.");
  } else if (reason && !tooSoon) {
    const table = buildTable(levels, snap.now);
    const forecast = plan.planned
      .map((f) => `${range(f.start, f.end)}${label(f.start)}: ${pct(f.socStart)} → ${pct(f.socEnd)} ${f.emptyAt ? "✗" : "✓"}`)
      .join("\n");
    const summary =
      `${formatTable(table)}\nПричина: ${reason.text}\nЗараз ${pct(snap.soc)}.` +
      (forecast ? `\n\nВідключення:\n${forecast}` : "") +
      (look.forecastFrom !== null && plan.planned.some((f) => f.start >= look.forecastFrom!)
        ? `\n(можливе — графіка ще немає, готуюся до відключень одразу після відомого графіка: ${look.assumedLabel})`
        : "");
    if (live) {
      // Перед першим записом запам'ятовуємо таблицю користувача, щоб /stop її повернув.
      next.manualTable ??= snap.settings!.slots;
      write = { table, summary, reason: reason.text };
    } else {
      next.table = table;
      messages.push(`🔋 ПРОБНИЙ РЕЖИМ — в інвертор нічого не записано.\nЗаписав би таку таблицю:\n${summary}`);
    }
  }

  next.writes = next.writes.filter((ts) => snap.now - ts < 31 * DAY);
  for (const [key, at] of Object.entries(next.alerts)) {
    if (snap.now - at > 3 * DAY) delete next.alerts[key];
  }
  return { state: next, messages, broadcast, write };
}

/** Помилки повідомляємо не частіше ніж раз на годину, якщо текст той самий. */
export function errorMessage(state: State, error: Error, now: number): string | null {
  const same = state.lastError?.message === error.message;
  if (same && now - state.lastError!.at < 3600_000) return null;
  state.lastError = { message: error.message, at: now };
  return `⚠️ Помилка автоматики: ${error.message}`;
}
