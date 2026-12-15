import { effectiveOutages, planFor, type Snapshot } from "./engine.ts";
import { clock, pct, range } from "./format.ts";
import type { TouSlot } from "./planner.ts";
import type { Store } from "./state.ts";
import { formatTable } from "./tou.ts";

const HELP =
  "Команди:\n/status — батарея, світло і наступне відключення\n" +
  "/stop — поставити автоматику на паузу\n/start — увімкнути автоматику";

export interface BotDeps {
  store: Store;
  snapshot: () => Promise<Snapshot>;
}

export function statusText(snap: Snapshot, paused: boolean, proposed: TouSlot[] | null): string {
  const grid = snap.gridOn === null ? "світло: невідомо" : snap.gridOn ? "світло є" : "⚡ світла НЕМАЄ";
  const lines = [
    `🔋 ${pct(snap.soc)} · ${grid}`,
    `Споживання ${snap.loadKwNow?.toFixed(2) ?? "?"} кВт · сонце ${snap.solarKwNow?.toFixed(2) ?? "?"} кВт`,
  ];
  if (snap.stale) lines.push("📡 Дані інвертора застарілі");

  const { outages, note } = effectiveOutages(snap);
  if (note) lines.push(`⚠️ ${note}`);
  if (snap.schedule.knownUntil <= snap.now) {
    lines.push("\nГрафіка на сьогодні немає.");
  } else {
    const plan = planFor(snap, outages);
    const next = plan.planned[0];
    if (!next) {
      lines.push("\nДо кінця відомого графіка відключень немає.");
    } else {
      const verdict = next.emptyAt ? `✗ вистачить лише до ${clock(next.emptyAt)}` : "✓ вистачить";
      const title = next.start <= snap.now ? "Зараз відключення" : "Наступне відключення";
      lines.push(`\n${title}: ${range(next.start, next.end)}`, `${pct(next.socStart)} → ${pct(next.socEnd)} ${verdict}`);
      const more = plan.planned.length - 1;
      if (more > 0) lines.push(`і ще ${more} до кінця графіка`);
    }
  }

  if (snap.settings) {
    lines.push(`\nВ інверторі зараз:\n${formatTable(snap.settings.slots)}`);
  }
  if (proposed && !paused) lines.push(`\nАвтоматика пропонує:\n${formatTable(proposed)}`);
  lines.push(
    `\nАвтоматика: ${paused ? "⏸ на паузі (/start, щоб увімкнути)" : "увімкнена, пробний режим — в інвертор не пише"}`,
  );
  return lines.join("\n");
}

/** Відповідь на повідомлення з дозволеного чату. */
export async function handleCommand(text: string, deps: BotDeps): Promise<string> {
  const command = text.trim().split(/[\s@]/)[0]?.toLowerCase();
  const { store } = deps;

  if (command === "/stop") {
    if (await store.isPaused()) return "Автоматика вже на паузі.";
    await store.setPaused(true);
    return (
      "⏸ Автоматику поставлено на паузу: таблицю в інверторі вона більше не змінюватиме.\n" +
      "Сповіщення про графік і відключення приходитимуть далі.\n" +
      "Зараз пробний режим, тож в інверторі нічого не змінювалося. /start — увімкнути знову."
    );
  }
  if (command === "/start") {
    const wasPaused = await store.isPaused();
    await store.setPaused(false);
    return `${wasPaused ? "▶️ Автоматику увімкнено." : "Автоматика працює."} Пробний режим: в інвертор нічого не пише.\n\n${HELP}`;
  }
  if (command === "/status") {
    const [snap, paused, state] = await Promise.all([deps.snapshot(), store.isPaused(), store.load()]);
    return statusText(snap, paused, state.table);
  }
  return HELP;
}

