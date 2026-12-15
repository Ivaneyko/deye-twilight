import { config } from "./config.ts";
import { applyTable, type Apply } from "./control.ts";
import { dashboardToken, LINK_DAYS } from "./dashboard/auth.ts";
import { outlook, planFor, type Cache, type Snapshot, type SnapshotOptions } from "./engine.ts";
import { clock, pct, range } from "./format.ts";
import type { State, Store } from "./state.ts";
import { formatTable } from "./tou.ts";

const HELP =
  "Команди:\n/status — батарея, світло і наступне відключення\n" +
  "/dashboard — посилання на дашборд\n" +
  "/stop — поставити автоматику на паузу\n/start — увімкнути автоматику";

export interface BotDeps {
  store: Store;
  snapshot: (cache: Cache, options?: SnapshotOptions) => Promise<Snapshot>;
  /** Запис таблиці в інвертор (для /stop у живому режимі). */
  apply?: Apply;
  live?: boolean;
  /** Публічна адреса застосунку, напр. https://deye-twilight.vercel.app */
  baseUrl?: string;
  now?: () => number;
}

const DAY = 24 * 3600_000;

export function statusText(snap: Snapshot, paused: boolean, state: State, live: boolean): string {
  const grid = snap.gridOn === null ? "світло: невідомо" : snap.gridOn ? "світло є" : "⚡ світла НЕМАЄ";
  const lines = [
    `🔋 ${pct(snap.soc)} · ${grid}`,
    `Споживання ${snap.loadKwNow?.toFixed(2) ?? "?"} кВт · сонце ${snap.solarKwNow?.toFixed(2) ?? "?"} кВт`,
  ];
  if (snap.stale) lines.push("📡 Дані інвертора застарілі");

  const look = outlook(snap);
  for (const note of look.notes) lines.push(`⚠️ ${note}`);
  if (snap.schedule.knownUntil > snap.now) {
    const plan = planFor(snap, look);
    const isForecast = (start: number) => look.forecastFrom !== null && start >= look.forecastFrom;
    const next = plan.planned[0];
    if (!next) {
      lines.push("\nВідключень попереду не видно.");
    } else {
      const verdict = next.emptyAt ? `✗ вистачить лише до ${clock(next.emptyAt)}` : "✓ вистачить";
      const title = next.start <= snap.now ? "Зараз відключення" : "Наступне відключення";
      lines.push(
        `\n${title}: ${range(next.start, next.end)}${isForecast(next.start) ? " (можливе)" : ""}`,
        `${pct(next.socStart)} → ${pct(next.socEnd)} ${verdict}`,
      );
      const more = plan.planned.slice(1);
      const known = more.filter((f) => !isForecast(f.start)).length;
      if (known) lines.push(`і ще ${known} за графіком`);
      if (more.length > known) lines.push(`Графіка далі немає: готуюся до відключень: ${look.assumedLabel}`);
    }
    const charge = plan.windows.find((w) => w.chargeStart !== null);
    if (charge) lines.push(`Заряд від мережі: ${range(charge.chargeStart!, charge.chargeEnd!)} до ${pct(charge.targetSoc)}`);
  }

  if (snap.settings) {
    lines.push(`\nВ інверторі зараз:\n${formatTable(snap.settings.slots)}`);
  }
  if (!live && state.table && !paused) lines.push(`\nАвтоматика пропонує:\n${formatTable(state.table)}`);
  const mode = paused
    ? "⏸ на паузі (/start, щоб увімкнути)"
    : live
      ? "увімкнена, керує інвертором"
      : "увімкнена, пробний режим — в інвертор не пише";
  lines.push(`\nАвтоматика: ${mode}`);
  if (live) {
    const today = state.writes.filter((ts) => snap.now - ts < DAY).length;
    lines.push(`Записів в інвертор: ${today} за добу, ${state.writes.length} за 31 день`);
  }
  return lines.join("\n");
}

/** Відповідь на повідомлення з дозволеного чату. */
export async function handleCommand(text: string, deps: BotDeps): Promise<string> {
  const command = text.trim().split(/[\s@]/)[0]?.toLowerCase();
  const { store } = deps;
  const live = deps.live ?? config.live;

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
          ? `Повернув твою таблицю:\n${formatTable(state.manualTable)}`
          : `⚠️ Не вдалося повернути твою таблицю (${result.problem}). Постав її вручну:\n${formatTable(state.manualTable)}`,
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
    return `📊 Дашборд (посилання діє ${LINK_DAYS} днів, не пересилай стороннім):\n${url}`;
  }
  if (command === "/status") {
    const [state, paused] = await Promise.all([store.load(), store.isPaused()]);
    const snap = await deps.snapshot(state, { readSettings: false });
    return statusText(snap, paused, state, live);
  }
  return HELP;
}

