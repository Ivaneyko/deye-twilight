import { config } from "./config.ts";
import { applyTable, type Apply } from "./control.ts";
import { dashboardToken, LINK_DAYS } from "./dashboard/auth.ts";
import { fullChargeActive, outlook, planFor, type Cache, type Snapshot, type SnapshotOptions } from "./engine.ts";
import { clock, day, pct, range } from "./format.ts";
import { addDays, HOUR, kyivDate, kyivToEpoch } from "./time.ts";
import type { State, Store } from "./state.ts";
import type { InlineKeyboard } from "./telegram.ts";
import { formatTable } from "./tou.ts";
import { duration, esc, n, runtimeMs, share, when } from "./words.ts";

export type Role = "owner" | "viewer";

const VIEWER_HELP =
  "Команди:\n/status — батарея, світло і наступне відключення\n/dashboard — посилання на дашборд\n/inverter — налаштування інвертора";
const HELP = `${VIEWER_HELP}\n/full — зарядити батарею до 100% сьогодні (/full off — скасувати)\n/stop — поставити автоматику на паузу\n/start — увімкнути автоматику`;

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

/** Скільки заряджатися до 100% лише від мережі (сонце скоротить). */
const fullChargeMs = (soc: number) =>
  ((((100 - soc) / 100) * config.battery.capacityKwh) / (config.battery.chargeKw * config.battery.chargeEfficiency)) * HOUR;
/** Менші потоки — похибка замірів і власне споживання інвертора. */
const NOISE_KW = 0.05;
/** Оцінка часу не точніша за 10 хв; коротку не округлюємо. */
const roughly = (ms: number) => (ms < HOUR ? ms : Math.round(ms / 600_000) * 600_000);

/**
 * Звідки будинок живе зараз: спершу сонце, далі батарея, решта — мережа.
 * Порожньо, якщо Deye не повідомив потоки.
 */
export function loadSources(snap: Snapshot): { label: string; kw: number }[] {
  const { gridKwNow, batteryKwNow } = snap;
  if (gridKwNow === null || batteryKwNow === null) return [];
  const load = snap.loadKwNow ?? 0;
  const solar = Math.min(load, snap.solarKwNow ?? 0);
  const rest = load - solar;
  // Без потоку з мережі її частки бути не може: розбіжність замірів списуємо на батарею.
  const battery = gridKwNow < NOISE_KW ? rest : Math.min(rest, Math.max(0, batteryKwNow));
  return [
    { label: "від сонця", kw: solar },
    { label: "з батареї", kw: battery },
    { label: "з мережі", kw: rest - battery },
  ].filter((s) => s.kw >= NOISE_KW);
}

/** Відповідь на /status у розмітці Telegram HTML; весь текст з даних екранований. */
export function statusText(snap: Snapshot, paused: boolean, live: boolean, role: Role = "owner"): string {
  const { now } = snap;
  const minSoc = snap.settings?.minSoc ?? config.battery.minSoc;
  const look = outlook(snap);
  const plan = snap.schedule.knownUntil > now ? planFor(snap, look) : null;
  const isPossible = (start: number) => look.forecastFrom !== null && start >= look.forecastFrom;
  const known = plan?.planned.filter((f) => !isPossible(f.start)) ?? [];
  const possible = plan?.planned.find((f) => isPossible(f.start));

  // 1. Головне — одним рядком.
  const short = known.find((f) => f.emptyAt);
  let verdict: string;
  if (short) {
    verdict = `🔴 <b>На відключення ${when(short.start, short.end, now)} батареї не вистачить</b>`;
  } else if (known.some((f) => f.start <= now)) {
    verdict = `🟢 <b>Батареї вистачить до кінця відключення</b>`;
  } else if (snap.gridOn === false) {
    verdict = "🟡 <b>Світла немає, хоча за графіком мало б бути</b>";
  } else if (known.length) {
    verdict = `🟢 <b>Усе гаразд — батареї вистачить на всі відключення</b>`;
  } else if (possible?.emptyAt) {
    verdict = "🟡 <b>Відключень за графіком немає</b>, але на можливе вночі заряду може забракнути";
  } else {
    verdict = "🟢 <b>Усе гаразд — відключень за графіком немає</b>";
  }
  const lines = [verdict, ""];

  // 2. Зараз.
  const grid = snap.gridOn === null ? "❔ світло: невідомо" : snap.gridOn ? "🔌 світло є" : "🕯 <b>світла немає</b>";
  const charging = -(snap.batteryKwNow ?? 0);
  lines.push(`🔋 <b>${pct(snap.soc)}</b>${charging >= NOISE_KW ? `, заряджається (${n(charging)} кВт)` : ""}  ·  ${grid}`);
  const load = snap.loadKwNow ?? 0;
  const solarNow = snap.solarKwNow ?? 0;
  const sources = loadSources(snap);
  const only = sources.length === 1 ? ` — ${sources[0]!.label}` : "";
  lines.push(`🏠 Будинок споживає <b>${n(load, 2)} кВт</b>${only}`);
  if (sources.length > 1) lines.push(`      ${sources.map((s) => `${s.label} ${n(s.kw, 2)}`).join(" · ")}`);
  // Без мережі з батареї йде споживання мінус те, що зараз покриває сонце.
  const fromBattery = load - solarNow;
  if (fromBattery >= NOISE_KW) {
    const runtime = duration(roughly(runtimeMs(snap.soc, minSoc, fromBattery)));
    const lasts = `атареї вистачить на ${runtime.startsWith("понад") ? runtime : `~${runtime}`}`;
    const pace = solarNow >= NOISE_KW ? "якщо споживання й сонце не зміняться" : "якщо споживання не зміниться";
    lines.push(snap.gridOn === false ? `⏱ Б${lasts}, ${pace}` : `⏱ Якщо світло зникне зараз, б${lasts}, ${pace}`);
  }

  // Сонце: зараз, від ранку (лічильник інвертора) і скільки обережно чекаємо до вечора.
  const tomorrow = kyivToEpoch(addDays(kyivDate(now), 1));
  let ahead = 0;
  for (let ts = now; ts < tomorrow; ts += HOUR) ahead += snap.solar(ts) * Math.min(1, (tomorrow - ts) / HOUR);
  const sun: string[] = [];
  if (solarNow >= NOISE_KW) sun.push(`зараз <b>${n(solarNow)} кВт</b>`);
  if (snap.solarTodayKwh != null && snap.solarTodayKwh >= 0.05) {
    sun.push(`за сьогодні ${n(snap.solarTodayKwh)} кВт·год (${share(snap.solarTodayKwh)})`);
  }
  if (ahead >= 0.1) sun.push(`до заходу ще ≈${n(ahead)} кВт·год`);
  if (sun.length) lines.push(`☀️ Панелі: ${sun.join(" · ")}`);
  if (snap.stale) lines.push("📡 Дані інвертора застарілі");
  for (const note of look.notes) lines.push(`⚠️ ${esc(note)}`);

  // 3. Відключення.
  if (plan) {
    if (known.length) lines.push("");
    for (const f of known) {
      const ok = f.emptyAt ? `🔴 вистачить лише до ${clock(f.emptyAt)}` : "✅ вистачить";
      if (f.start <= now) {
        lines.push(`🕯 <b>Зараз відключення</b> — світло дадуть о ${clock(f.end, true)} (через ${duration(f.end - now)})`);
      } else {
        lines.push(`⏳ <b>Відключення через ${duration(f.start - now)}</b> — ${when(f.start, f.end, now)}`);
      }
      lines.push(`      батарея ${pct(f.socStart)} → ${pct(f.socEnd)}  ${ok}`);
    }
    if (possible) {
      const ok = possible.emptyAt ? `🔴 вистачить лише до ${clock(possible.emptyAt)}` : "✅ вистачить";
      lines.push(
        "",
        `🌙 <b>Графіка на ${kyivDate(possible.start) === kyivDate(now) ? "решту дня" : "завтра"} ще немає</b>`,
        `      готуюся до найважчого за останні тижні: з ${clock(look.forecastFrom!)}, ${esc(look.assumedLabel)}`,
        `      батарея ${pct(possible.socStart)} → ${pct(possible.socEnd)}  ${ok}`,
      );
    }
    const charge = plan.windows.find((w) => w.chargeStart !== null);
    if (charge && !fullChargeActive(snap)) {
      lines.push(`⚡️ Дозаряджу від мережі ${when(charge.chargeStart!, charge.chargeEnd!, now)} до ${pct(charge.targetSoc)}`);
    }
  }

  if (fullChargeActive(snap)) {
    lines.push("", `⚡️ <b>Заряджаю до 100%</b> (попросили через /full), орієнтовно до ${clock(now + fullChargeMs(snap.soc))}`);
  }

  if (role === "owner") {
    lines.push("");
    lines.push(
      paused
        ? "⏸ Автоматика <b>на паузі</b> — /start, щоб увімкнути"
        : live
          ? "🤖 Автоматика керує інвертором"
          : "🧪 Пробний режим — в інвертор не пише",
    );
  }
  return lines.join("\n");
}

/** Кнопки під /status: оновити те саме повідомлення, відкрити дашборд, налаштування. */
export function statusKeyboard(baseUrl: string | undefined, now: number): InlineKeyboard {
  const row: InlineKeyboard[number] = [{ text: "🔄 Оновити", callback_data: "status" }];
  if (baseUrl) row.push({ text: "📊 Дашборд", url: `${baseUrl}/api/dashboard?t=${dashboardToken(now + LINK_DAYS * DAY)}` });
  return [row, [{ text: "🗓 Налаштування інвертора", callback_data: "inverter" }]];
}

/** Відповідь на /inverter: таблиця Time of Use людською мовою. */
export function inverterText(snap: Snapshot, state: State, live: boolean): string {
  if (!snap.settings) return "Не вдалося прочитати налаштування інвертора. Спробуй за кілька хвилин.";
  const s = snap.settings;
  const lines = [
    "🗓 <b>Налаштування інвертора</b>",
    "Що робить батарея, поки є світло:",
    `<pre>${esc(formatTable(s.slots))}</pre>`,
    "• <b>тримати заряд</b> — батарея нічого не віддає в будинок, він живе від сонця й мережі; сонце її дозаряджає",
    "• <b>не нижче X%</b> — якщо заряд нижчий, дозаряджає від мережі; якщо вищий — віддає зайве в будинок",
    "• <b>віддати в будинок до X%</b> — будинок живе від сонця й батареї до X% (стільки треба на відключення попереду), далі від мережі; сонце батарею дозаряджає",
    `Без світла будинок живе від батареї до мінімуму ${s.minSoc}%.`,
    `Струм заряду від мережі: ${s.gridChargeAmps} А.`,
  ];
  if (!live && state.table) lines.push("", "💡 <b>Автоматика пропонує</b> (пробний режим, не записано):", `<pre>${esc(formatTable(state.table))}</pre>`);
  return lines.join("\n");
}

/** Відповідь на повідомлення з дозволеного чату. */
export async function handleCommand(text: string, deps: BotDeps): Promise<string> {
  const command = text.trim().split(/[\s@]/)[0]?.toLowerCase();
  const { store } = deps;
  const live = deps.live ?? config.live;
  const role = deps.role ?? "owner";

  if (role === "viewer" && (command === "/stop" || command === "/start" || command === "/full")) {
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
  if (command === "/full") {
    const now = (deps.now ?? Date.now)();
    if (text.trim().split(/\s+/)[1]?.toLowerCase() === "off") {
      const was = await store.fullUntil();
      await store.setFullUntil(null);
      return was && was > now
        ? "Скасовано: автоматика повертається до звичайного режиму в найближчому запуску (до 15 хв)."
        : "Заряд до 100% і так не замовлено.";
    }
    const state = await store.load();
    const snap = await deps.snapshot(state, { readSettings: false });
    if (snap.soc >= 100) return "🔋 Батарея вже заряджена до 100%.";
    await store.setFullUntil(kyivToEpoch(addDays(kyivDate(now), 1)));
    return [
      `⚡️ Заряджу батарею до 100% від мережі й сонця. Зараз ${pct(snap.soc)}, орієнтовно до ${clock(now + fullChargeMs(snap.soc))}.`,
      "Таблиця оновиться в найближчому запуску (до 15 хв). Коли заповниться — повернуся до звичайного режиму.",
      "Якщо до кінця дня не встигне, теж повернуся. /full off — скасувати.",
      ...((await store.isPaused()) ? ["⏸ Але автоматика на паузі: заряд почнеться після /start."] : []),
    ].join("\n");
  }
  if (command === "/dashboard") {
    if (!deps.baseUrl) return "Адреса дашборду невідома.";
    const now = (deps.now ?? Date.now)();
    const url = `${deps.baseUrl}/api/dashboard?t=${dashboardToken(now + LINK_DAYS * DAY)}`;
    return `📊 Дашборд (посилання діє ${LINK_DAYS} днів, не пересилай стороннім):\n${esc(url)}`;
  }
  if (command === "/status") {
    const [state, paused, fullUntil] = await Promise.all([store.load(), store.isPaused(), store.fullUntil()]);
    const snap = await deps.snapshot(state, { readSettings: false, fullUntil });
    return statusText(snap, paused, live, role);
  }
  if (command === "/inverter") {
    const state = await store.load();
    return inverterText(await deps.snapshot(state, { readSettings: false }), state, live);
  }
  return role === "viewer" ? VIEWER_HELP : HELP;
}

