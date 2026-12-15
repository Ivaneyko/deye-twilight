import { config } from "./config.ts";
import { applyTable, type Apply } from "./control.ts";
import { dashboardToken, LINK_DAYS } from "./dashboard/auth.ts";
import { outlook, planFor, type Cache, type Snapshot, type SnapshotOptions } from "./engine.ts";
import { clock, pct, range } from "./format.ts";
import { addDays, HOUR, kyivDate, kyivToEpoch } from "./time.ts";
import type { State, Store } from "./state.ts";
import { formatTable } from "./tou.ts";

export type Role = "owner" | "viewer";

const VIEWER_HELP = "Команди:\n/status — батарея, світло і наступне відключення\n/dashboard — посилання на дашборд";
const HELP = `${VIEWER_HELP}\n/stop — поставити автоматику на паузу\n/start — увімкнути автоматику`;

export interface BotDeps {
  store: Store;
  snapshot: (cache: Cache, options?: SnapshotOptions) => Promise<Snapshot>;
  /** Запис таблиці в інвертор (для /stop у живому режимі). */
  apply?: Apply;
  live?: boolean;
  /** Власник керує всім; глядач (напр. родина) бачить лише /status і /dashboard. */
  role?: Role;
  /** Публічна адреса застосунку, напр. https://deye-twilight.vercel.app */
  baseUrl?: string;
  now?: () => number;
}

const DAY = 24 * 3600_000;

const esc = (s: string) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);
const n = (value: number, digits = 1) => value.toFixed(digits).replace(".", ",");

/** Відповідь на /status у розмітці Telegram HTML; весь текст з даних екранований. */
export function statusText(snap: Snapshot, paused: boolean, state: State, live: boolean): string {
  const grid = snap.gridOn === null ? "❔ світло: невідомо" : snap.gridOn ? "🔌 світло є" : "🕯 <b>світла немає</b>";
  const lines = [`🔋 <b>${pct(snap.soc)}</b>  ·  ${grid}`, `🏠 Споживання <b>${n(snap.loadKwNow ?? 0, 2)} кВт</b>`];

  // Сонце: зараз, від ранку (лічильник інвертора) і скільки обережно чекаємо до вечора.
  const tomorrow = kyivToEpoch(addDays(kyivDate(snap.now), 1));
  let ahead = 0;
  for (let ts = snap.now; ts < tomorrow; ts += HOUR) ahead += snap.solar(ts) * Math.min(1, (tomorrow - ts) / HOUR);
  const sun = [`☀️ Панелі <b>${n(snap.solarKwNow ?? 0, 2)} кВт</b>`];
  if (snap.solarTodayKwh != null) sun.push(`сьогодні ${n(snap.solarTodayKwh)} кВт·год`);
  if (ahead >= 0.05) sun.push(`ще ≈${n(ahead)} кВт·год до вечора`);
  lines.push(sun.join("  ·  "));
  if (snap.stale) lines.push("📡 Дані інвертора застарілі");

  const look = outlook(snap);
  for (const note of look.notes) lines.push(`⚠️ ${esc(note)}`);
  if (snap.schedule.knownUntil > snap.now) {
    const plan = planFor(snap, look);
    const isForecast = (start: number) => look.forecastFrom !== null && start >= look.forecastFrom;
    const next = plan.planned[0];
    lines.push("");
    if (!next) {
      lines.push("🟢 Відключень попереду не видно");
    } else {
      const verdict = next.emptyAt ? `🔴 вистачить лише до ${clock(next.emptyAt)}` : "✅ вистачить";
      const title = next.start <= snap.now ? "🕯 <b>Зараз відключення</b>" : "⏳ <b>Наступне відключення</b>";
      lines.push(
        `${title}  ${range(next.start, next.end)}${isForecast(next.start) ? " <i>(можливе)</i>" : ""}`,
        `      ${pct(next.socStart)} → ${pct(next.socEnd)}  ${verdict}`,
      );
      const more = plan.planned.slice(1);
      const known = more.filter((f) => !isForecast(f.start));
      for (const f of known) {
        lines.push(`      далі ${range(f.start, f.end)}: ${pct(f.socStart)} → ${pct(f.socEnd)} ${f.emptyAt ? "🔴" : "✅"}`);
      }
      if (more.length > known.length) lines.push(`🌙 Графіка далі немає, готуюся до: ${esc(look.assumedLabel)}`);
    }
    const charge = plan.windows.find((w) => w.chargeStart !== null);
    if (charge) lines.push(`⚡️ Заряд від мережі ${range(charge.chargeStart!, charge.chargeEnd!)} до ${pct(charge.targetSoc)}`);
  }

  if (snap.settings) lines.push("", "🗓 <b>В інверторі зараз</b>", `<pre>${esc(formatTable(snap.settings.slots))}</pre>`);
  if (!live && state.table && !paused) lines.push("", "💡 <b>Автоматика пропонує</b>", `<pre>${esc(formatTable(state.table))}</pre>`);

  const mode = paused ? "⏸ <b>на паузі</b> — /start, щоб увімкнути" : live ? "🤖 керує інвертором" : "🧪 пробний режим — в інвертор не пише";
  lines.push("", mode);
  if (live && !paused) {
    const today = state.writes.filter((ts) => snap.now - ts < DAY).length;
    lines.push(`✍️ Записів: ${today} за добу, ${state.writes.length} за 31 день`);
  }
  lines.push("📊 /dashboard");
  return lines.join("\n");
}

/** Відповідь на повідомлення з дозволеного чату. */
export async function handleCommand(text: string, deps: BotDeps): Promise<string> {
  const command = text.trim().split(/[\s@]/)[0]?.toLowerCase();
  const { store } = deps;
  const live = deps.live ?? config.live;
  const role = deps.role ?? "owner";

  if (role === "viewer" && (command === "/stop" || command === "/start")) {
    return command === "/start" ? `Привіт! ${VIEWER_HELP}` : "Ця команда доступна лише власнику.";
  }

  if (command === "/stop") {
    if (await store.isPaused()) return "Автоматика вже на паузі.";
    // Спершу пауза: навіть якщо повернути таблицю не вийде, автоматика більше нічого не запише.
    await store.setPaused(true);
    const lines = [
      "⏸ Автоматику поставлено на паузу: таблицю в інверторі вона більше не змінюватиме.",
      "Сповіщення про графік і відключення приходитимуть далі.",
    ];
    const state = await store.load();
    if (!live) {
      lines.push("Пробний режим, тож в інверторі нічого не змінювалося.");
    } else if (!state.manualTable) {
      lines.push("Автоматика ще нічого не записувала, тож в інверторі твоя таблиця.");
    } else {
      const result = await (deps.apply ?? applyTable)(state.manualTable);
      lines.push(
        result.ok
          ? `Повернув твою таблицю:\n<pre>${esc(formatTable(state.manualTable))}</pre>`
          : `⚠️ Не вдалося повернути твою таблицю (${esc(result.problem ?? "")}). Постав її вручну:\n<pre>${esc(formatTable(state.manualTable))}</pre>`,
      );
    }
    lines.push("/start — увімкнути знову.");
    return lines.join("\n");
  }
  if (command === "/start") {
    const wasPaused = await store.isPaused();
    await store.setPaused(false);
    const mode = live
      ? "Керує інвертором: таблиця оновиться в найближчому запуску (до 15 хв)."
      : "Пробний режим: в інвертор нічого не пише.";
    return `${wasPaused ? "▶️ Автоматику увімкнено." : "Автоматика працює."} ${mode}\n\n${HELP}`;
  }
  if (command === "/dashboard") {
    if (!deps.baseUrl) return "Адреса дашборду невідома.";
    const now = (deps.now ?? Date.now)();
    const url = `${deps.baseUrl}/api/dashboard?t=${dashboardToken(now + LINK_DAYS * DAY)}`;
    return `📊 Дашборд (посилання діє ${LINK_DAYS} днів, не пересилай стороннім):\n${esc(url)}`;
  }
  if (command === "/status") {
    const [state, paused] = await Promise.all([store.load(), store.isPaused()]);
    const snap = await deps.snapshot(state, { readSettings: false });
    return statusText(snap, paused, state, live);
  }
  return role === "viewer" ? VIEWER_HELP : HELP;
}

