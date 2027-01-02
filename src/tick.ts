import { config } from "./config.ts";
import { floorSoc, fullChargeActive, outlook, overdueOutage, planFor, type Snapshot } from "./engine.ts";
import { clock, day, pct, range } from "./format.ts";
import type { TouSlot } from "./planner.ts";
import { scheduleKeyOf, scheduleNews } from "./scheduleNews.ts";
import { duration, n } from "./words.ts";

import type { State } from "./state.ts";
import { behavesSame, buildTable, desiredLevels, formatTable, updateReason } from "./tou.ts";

const DAY = 24 * 3600_000;
const REMIND_BEFORE_MS = 60 * 60_000;
/** Від такої генерації панелей сусідня сонячна ферма теж на повній і напруга в мережі стрибає. */
const SUNNY_GRID_TRIP_KW = 2;

/** Високе споживання має втриматися між двома запусками, щоб не тривожити через чайник. */
const LOAD_CONFIRM_MS = 10 * 60_000;
/** Сяде за 10 хв до світла чи пізніше — не тривожимо: це в межах похибки. */
const LOAD_SLACK_MS = 10 * 60_000;

/**
 * Скільки кВт будинок може брати в середньому від `from` до `to` без світла, щоб батарея
 * з заряду `soc` дотягнула до кінця: запас понад мінімум плюс сонце, на яке розраховуємо.
 */
export function budgetKw(snap: Snapshot, soc: number, from: number, to: number): number {
  const b = config.battery;
  const usable = Math.max(0, ((soc - floorSoc(snap)) / 100) * b.capacityKwh) * b.dischargeEfficiency;
  let solar = 0;
  for (let ts = from; ts < to; ts += 5 * 60_000) solar += snap.solar(ts) * (5 / 60);
  return (usable + solar) / Math.max(1 / 60, (to - from) / 3600_000);
}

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
  /** Зміни в графіку відключень, для всіх; розмітка Telegram HTML. */
  scheduleNews: string | null;
  /** /full виконано або термін минув: run.ts прибирає прохання. */
  fullDone: boolean;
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
  const scheduleKey = scheduleKeyOf(snap.schedule.days);
  let news: string | null = null;
  if (scheduleKey !== next.scheduleKey) {
    news = scheduleNews(next.scheduleKey, snap.schedule.days, snap.now, config.outageGroup);
    next.scheduleKey = scheduleKey;
  }

  // Попередження (не прочитали інвертор, немає прогнозу) — те саме не частіше разу на годину.
  for (const warning of snap.warnings) once(`warn:${warning}:${Math.floor(snap.now / 3600_000)}`, `⚠️ ${warning}`);

  const fullDone = snap.fullUntil != null && !fullChargeActive(snap);
  if (fullDone) {
    messages.push(
      snap.soc >= 100 ? "🔋 Батарею заряджено до 100%." : `🔋 До 100% зарядити не встиг: зараз ${pct(snap.soc)}.`,
    );
  }

  const look = outlook(snap);
  if (snap.gridOn === false && look.notes.some((n) => n.includes("поза графіком"))) {
    // Відключення скінчилося недавно: світло просто запізнюється, а не вимкнули знову.
    const late = overdueOutage(snap);
    const text = late && snap.now - late.end < 3 * 3600_000
      ? `⚡ Світло мали дати о ${clock(late.end, true)}, але його досі немає.`
      : snap.solarKwNow !== null && snap.solarKwNow >= SUNNY_GRID_TRIP_KW
        ? `⚡ Світла немає поза графіком. Панелі дають ${n(snap.solarKwNow, 1)} кВт: схоже, через сусідню сонячну ферму в мережі висока напруга, і інвертор від неї відключився.`
        : "⚡ Світла немає поза графіком.";
    once(`unscheduled:${Math.floor(snap.now / 3600_000)}`, text);
  }
  if (snap.stale) once(`stale:${Math.floor(snap.now / 3600_000)}`, "📡 Дані інвертора застарілі: перевір інтернет або стік");
  if (snap.schedule.knownUntil <= snap.now) {
    once(`noschedule:${day(snap.now)}`, `📅 Графіка на сьогодні немає: тримаю заряд на можливе відключення (${look.assumedLabel}).`);
  }
  const plan = planFor(snap, look);
  const label = (start: number) => (look.forecastFrom !== null && start >= look.forecastFrom ? " (можливе)" : "");

  // Нагадування за годину: точний запуск рівно за 60 хв, запасний — у межах наступних 15 хв.
  const broadcast: string[] = [];
  for (const f of plan.planned) {
    if (look.forecastFrom !== null && f.start >= look.forecastFrom) continue; // лише за графіком
    const left = f.start - snap.now;
    const key = `remind:${f.start}`;
    if (left <= 0 || left > REMIND_BEFORE_MS || next.alerts[key]) continue;
    next.alerts[key] = snap.now;
    broadcast.push(
      `⏳ О ${clock(f.start)} вимкнуть світло до ${clock(f.end, true)} (на ${duration(f.end - f.start)}).\n` +
        (f.emptyAt
          ? `🔴 Батареї вистачить лише до ${clock(f.emptyAt)}, з ${clock(f.emptyAt)} до ${clock(f.end, true)} світла не буде.`
          : `✅ Батареї вистачить: ${pct(f.socStart)} → ~${pct(f.socEnd)}.`),
    );
  }

  // Споживання під час відключення: духовка чи індукція можуть посадити батарею раніше,
  // ніж дадуть світло. Поки світло є, ризику немає: інвертор не опустить батарею нижче
  // рівня з таблиці, решту дасть мережа.
  const ongoing = snap.gridOn === false ? plan.planned.find((f) => f.start <= snap.now && snap.now < f.end) : undefined;
  if (ongoing && snap.loadKwNow !== null) {
    const allowed = budgetKw(snap, snap.soc, snap.now, ongoing.end);
    const usable = Math.max(0, ((snap.soc - floorSoc(snap)) / 100) * config.battery.capacityKwh) * config.battery.dischargeEfficiency;
    const drain = Math.max(0.05, snap.loadKwNow - (snap.solarKwNow ?? 0));
    const emptyAt = snap.now + (usable / drain) * 3600_000;
    const high = snap.loadKwNow > allowed && emptyAt < ongoing.end - LOAD_SLACK_MS;
    if (!high) {
      delete next.alerts["load:seen"];
      if (next.alerts["load:warned"]) {
        delete next.alerts["load:warned"];
        broadcast.push(
          `✅ Споживання впало до ${n(snap.loadKwNow, 2)} кВт — батареї (${pct(snap.soc)}) вистачить до світла о ${clock(ongoing.end, true)}.`,
        );
      }
    } else if (!next.alerts["load:seen"]) {
      // Перший раз може бути чайник на дві хвилини: чекаємо підтвердження наступним запуском.
      next.alerts["load:seen"] = snap.now;
    } else if (snap.now - next.alerts["load:seen"]! >= LOAD_CONFIRM_MS && !next.alerts[`load:${Math.floor(snap.now / 3600_000)}`]) {
      next.alerts[`load:${Math.floor(snap.now / 3600_000)}`] = snap.now;
      next.alerts["load:warned"] = snap.now;
      broadcast.push(
        `🔴 Будинок зараз бере ${n(snap.loadKwNow, 2)} кВт. З таким споживанням батарея (${pct(snap.soc)}) сяде о ${clock(emptyAt)}, ` +
          `а світло дадуть о ${clock(ongoing.end, true)}.`,
      );
    }
  } else {
    delete next.alerts["load:seen"];
    delete next.alerts["load:warned"];
  }

  for (const f of plan.planned) {
    if (f.emptyAt) {
      once(
        // Можливе відключення зсувається разом із часом: про нього — раз на день.
        label(f.start) ? `short:possible:${day(f.start)}` : `short:${f.start}`,
        `🔴 Не вистачить навіть із зарядом: відключення ${range(f.start, f.end)}${label(f.start)}, ` +
          `батарея скінчиться о ${clock(f.emptyAt)}.`,
      );
    }
  }

  // На паузі сповіщення лишаються, а таблицю не чіпаємо.
  const levels = desiredLevels(plan.goals, snap.now, () => floorSoc(snap));
  // Наживо порівнюємо з тим, що справді стоїть в інверторі.
  const current = live ? (snap.settings?.slots ?? null) : next.table;
  let write: TickResult["write"] = null;
  const canCompare = !live || snap.settings !== null;
  const reason = paused || !canCompare ? null : updateReason(current, levels, snap.now, live ? plan.currentSocAt : null);
  const lastWrite = next.writes.at(-1) ?? 0;
  const tooSoon = live && reason?.kind !== "unsafe" && snap.now - lastWrite < config.minWriteGapMs;

  const table = reason && !tooSoon ? buildTable(levels, snap.now) : null;
  // Шість проміжків не завжди передають план точно: ту саму таблицю вдруге не пишемо.
  const redundant = table && reason?.kind === "waste" && current && behavesSame(current, table, snap.now);

  if (live && snap.settings && !snap.settings.touOn) {
    once(`touoff:${day(snap.now)}`, "⚠️ Time of Use в інверторі вимкнено: автоматика нічого не записує.");
  } else if (table && !redundant) {
    // Можливі відключення зсуваються разом із часом, тож годин не називаємо.
    const forecast = plan.planned
      .filter((f) => !label(f.start))
      .map((f) => `${range(f.start, f.end)}${label(f.start)}: ${pct(f.socStart)} → ${pct(f.socEnd)} ${f.emptyAt ? "✗" : "✓"}`)
      .join("\n");
    const summary =
      `${formatTable(table)}\nПричина: ${reason!.text}\nЗараз ${pct(snap.soc)}.` +
      (forecast ? `\n\nВідключення:\n${forecast}` : "") +
      (look.forecastFrom !== null && plan.planned.some((f) => f.start >= look.forecastFrom!)
        ? `\n\nДалі графіка ще немає: батарея весь час готова до відключення (${look.assumedLabel}).`
        : "");
    if (live) {
      // Перед першим записом запам'ятовуємо таблицю користувача, щоб /stop її повернув.
      next.manualTable ??= snap.settings!.slots;
      write = { table, summary, reason: reason!.text };
    } else {
      next.table = table;
      messages.push(`🔋 ПРОБНИЙ РЕЖИМ — в інвертор нічого не записано.\nЗаписав би таку таблицю:\n${summary}`);
    }
  }

  next.writes = next.writes.filter((ts) => snap.now - ts < 31 * DAY);
  for (const [key, at] of Object.entries(next.alerts)) {
    if (snap.now - at > 3 * DAY) delete next.alerts[key];
  }
  return { state: next, messages, broadcast, scheduleNews: news, write, fullDone };
}

/** Помилки повідомляємо не частіше ніж раз на годину, якщо текст той самий. */
export function errorMessage(state: State, error: Error, now: number): string | null {
  const same = state.lastError?.message === error.message;
  if (same && now - state.lastError!.at < 3600_000) return null;
  state.lastError = { message: error.message, at: now };
  return `⚠️ Помилка автоматики: ${error.message}`;
}
