import { parseArgs } from "node:util";
import { config } from "./config.ts";
import { Deye } from "./deye.ts";
import { floorSoc, outlook, planFor, snapshot, type Snapshot } from "./engine.ts";
import { fetchSolarForecast } from "./weather.ts";
import { clock, day, pct, range } from "./format.ts";
import { fetchSchedule } from "./outages.ts";
import type { OutageForecast } from "./planner.ts";
import { runOnce } from "./run.ts";
import { handleCommand } from "./bot.ts";
import { defaultStore } from "./state.ts";
import { Client } from "@upstash/qstash";
import { recentChats, setWebhook, telegram } from "./telegram.ts";
import { addDays, HOUR, kyivDate, kyivToEpoch, MINUTE } from "./time.ts";
import { buildTable, desiredLevels, formatTable } from "./tou.ts";

async function manualSnapshot(socArg: string | undefined, loadArg: string | undefined): Promise<Snapshot> {
  const soc = Number(socArg);
  const kw = Number(loadArg);
  if (!(soc >= 0 && soc <= 100) || !(kw > 0)) {
    throw new Error("Ручний режим: --soc 0..100 і --load <кВт>, обидва обов'язкові");
  }
  const now = Math.floor(Date.now() / (5 * MINUTE)) * 5 * MINUTE;
  const warnings: string[] = [];
  const [schedule, potential] = await Promise.all([
    fetchSchedule(config.outageGroup, kyivDate(now)),
    fetchSolarForecast().catch(() => null),
  ]);
  // Без історії інвертора: обережна частка, як у калібруванні за замовчуванням.
  const factor = 0.15;
  const solar = (ts: number) => (potential ? potential(ts) * factor : 0);
  console.log(`РУЧНІ ДАНІ, не з інвертора: заряд ${pct(soc)}, споживання ${kw} кВт`);
  return {
    now, soc, loadKwNow: null, solarKwNow: null, gridKwNow: null, batteryKwNow: null, solarTodayKwh: null, gridOn: null, stale: false, settings: null,
    schedule, solar, solarFactorToday: factor, load: () => kw, calibration: null, warnings,
  };
}

async function plan(opts: { soc?: string; load?: string }) {
  const manual = opts.soc !== undefined || opts.load !== undefined;
  const snap = manual ? await manualSnapshot(opts.soc, opts.load) : await snapshot();
  const { now, schedule, solar, settings } = snap;
  const today = kyivDate(now);

  if (!manual) {
    const grid = snap.gridOn === null ? "невідомо" : snap.gridOn ? "є" : "НЕМАЄ";
    console.log(
      `Батарея ${pct(snap.soc)} · споживання ${snap.loadKwNow!.toFixed(2)} кВт · ` +
        `сонце ${snap.solarKwNow!.toFixed(2)} кВт · мережа ${grid}`,
    );
  }
  if (snap.stale) console.log("⚠ Дані інвертора застарілі: можливо, роутер або стік без зв'язку");
  for (const w of snap.warnings) console.log(`⚠ ${w}`);
  const look = outlook(snap);
  for (const note of look.notes) console.log(`⚠ ${note}`);
  if (snap.calibration) {
    const c = snap.calibration;
    console.log(
      `Споживання: за годинами, як у 9 днів з 10 за ${21} днів. ` +
        `Сонце: ${Math.round(snap.solarFactorToday * 100)}% прогнозу сьогодні, ` +
        `${Math.round(c.solarLow * 100)}% надалі (звично ${Math.round(c.solarTypical * 100)}%, за ${c.solarDays} дн.)`,
    );
  }

  for (const d of [today, addDays(today, 1)]) {
    const from = kyivToEpoch(d);
    let kwh = 0;
    for (let ts = from; ts < kyivToEpoch(addDays(d, 1)); ts += HOUR) kwh += solar(ts);
    const s = schedule.days.find((x) => x.date === d);
    const list = s?.outages.map((o) => `${clock(o.start)}–${clock(o.end, true)}`).join(", ");
    console.log(
      `\n${day(from)}: ${s ? `без світла ${list || "—"} (станом на ${s.updatedAt ?? "?"})` : "графік ще не опубліковано"}` +
        `\n       сонце, на яке розраховую: ≈ ${kwh.toFixed(1)} кВт·год`,
    );
  }
  if (schedule.knownUntil <= now) {
    console.log(`\nГрафіка на сьогодні немає: тримай щонайменше ${pct(floorSoc(snap))}.`);
    return;
  }

  const result = planFor(snap, look);
  const label = (start: number) =>
    look.forecastFrom !== null && start >= look.forecastFrom ? `  (можливе: ${look.assumedLabel})` : "";
  const show = (title: string, list: OutageForecast[]) => {
    console.log(`\n${title}`);
    if (!list.length) console.log("  відключень попереду немає");
    for (const f of list) {
      const verdict = f.emptyAt ? `✗ вистачить лише до ${clock(f.emptyAt)}` : "✓ вистачить";
      console.log(`  ${range(f.start, f.end)}  ${pct(f.socStart)} → ${pct(f.socEnd)}  ${verdict}${label(f.start)}`);
    }
  };
  if (settings && result.current) {
    const slots = settings.slots.map((s) => `${s.time} ${s.soc}%${s.gridCharge ? "" : " без мережі"}`);
    console.log(
      `\nНалаштування інвертора: ${slots.join(", ")}; ` +
        `заряд від мережі ${settings.gridChargeAmps} А; мінімум ${settings.minSoc}%`,
    );
    show("З цими налаштуваннями:", result.current);
  }
  show("За планом:", result.planned);

  console.log("\nПлан заряду від мережі:");
  const charging = result.windows.filter((w) => w.chargeStart !== null);
  if (!charging.length) console.log("  заряджати не потрібно");
  for (const w of charging) {
    console.log(
      `  ${range(w.chargeStart!, w.chargeEnd!)}  до ${pct(w.targetSoc)}, ` +
        `${w.gridKwh.toFixed(1)} кВт·год ≈ ${(w.gridKwh * config.tariffUah).toFixed(0)} грн`,
    );
  }
  const table = buildTable(desiredLevels(result.goals, now, () => floorSoc(snap)), now);
  console.log(`\nТаблиця Time of Use під цей план (не записується):\n${formatTable(table)}`);
}

async function stats() {
  const tomorrow = addDays(kyivDate(Date.now()), 1);
  const days = await (await Deye.connect()).dailyEnergy(addDays(tomorrow, -30), tomorrow);
  if (!days.length) throw new Error("Deye не повернув статистику");
  const sum = (key: "consumptionKwh" | "purchaseKwh" | "generationKwh") =>
    days.reduce((total, d) => total + d[key], 0);
  console.table(
    days.map((d) => ({
      дата: d.date,
      "спожито, кВт·год": d.consumptionKwh,
      "з мережі, кВт·год": d.purchaseKwh,
      "сонце, кВт·год": d.generationKwh,
      "грн": Number((d.purchaseKwh * config.tariffUah).toFixed(2)),
    })),
  );
  console.log(
    `Разом за ${days.length} дн.: спожито ${sum("consumptionKwh").toFixed(1)}, ` +
      `з мережі ${sum("purchaseKwh").toFixed(1)}, сонце ${sum("generationKwh").toFixed(1)} кВт·год, ` +
      `${(sum("purchaseKwh") * config.tariffUah).toFixed(2)} грн`,
  );
}

async function setupTelegram(webhookUrl: string | undefined) {
  if (webhookUrl) {
    const url = new URL("/api/telegram", webhookUrl).href;
    await setWebhook(url);
    console.log(`Вебхук встановлено: ${url}\nТепер команди бота обробляє Vercel.`);
    return;
  }
  const chats = await recentChats();
  if (!chats.length) {
    console.log("Боту ще ніхто не писав. Надішли йому /start у Telegram і запусти команду ще раз.");
    return;
  }
  for (const c of chats) console.log(`TELEGRAM_CHAT_ID=${c.id}   # ${c.name}`);
  console.log("\nДодай потрібний рядок у .env");
}

/**
 * Розклад QStash, що кличе api/qstash точно о :00/:15/:30/:45. Повторний виклик
 * оновлює той самий розклад. Адреса — продакшн-адреса проєкту на Vercel.
 */
async function setupQstash(baseUrl: string | undefined) {
  if (!baseUrl) throw new Error("Вкажи продакшн-адресу: bun src/cli.ts qstash https://<проєкт>.vercel.app");
  const token = process.env.QSTASH_TOKEN;
  if (!token) throw new Error("Не задано QSTASH_TOKEN (Upstash Console → QStash)");
  const destination = new URL("/api/qstash", baseUrl).href;
  const id = await new Client({ token }).schedules.create({
    scheduleId: "deye-twilight-tick",
    destination,
    cron: "*/15 * * * *",
    retries: 0,
  });
  console.log(`Розклад QStash ${id.scheduleId}: ${destination} щочверть години.`);
}

/**
 * --print: показати повідомлення в терміналі замість Telegram.
 * --live: справді писати в інвертор. Без нього локально — завжди пробний режим,
 * бо локальний стан (.state.json) окремий від Vercel.
 */
async function runTick(print: boolean, live: boolean) {
  const notify = print ? async (text: string) => console.log(`\n${text}`) : telegram();
  const messages = await runOnce(notify, { live });
  console.log(`\nГотово: ${messages.length} повідомлень${print ? "" : " надіслано в Telegram"}.`);
}

try {
  const { values, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    allowPositionals: true,
    options: {
      soc: { type: "string" },
      load: { type: "string" },
      print: { type: "boolean" },
      live: { type: "boolean" },
    },
  });
  const command = positionals[0] ?? "plan";
  if (command === "stats") await stats();
  else if (command === "telegram") await setupTelegram(positionals[1]);
  else if (command === "qstash") await setupQstash(positionals[1]);
  else if (command === "bot") {
    // Локальна перевірка команд бота: bun run bot /status
    console.log(await handleCommand(positionals[1] ?? "", { store: defaultStore(), snapshot, live: values.live ?? false }));
  }
  else if (command === "tick") await runTick(values.print ?? false, values.live ?? false);
  else if (command === "plan") await plan(values);
  else throw new Error(`Невідома команда: ${command}`);
} catch (e) {
  console.error(`Помилка: ${(e as Error).message}`);
  process.exit(1);
}
