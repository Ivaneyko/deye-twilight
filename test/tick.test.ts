import { expect, test } from "bun:test";
import type { Snapshot } from "../src/engine.ts";
import { emptyState } from "../src/state.ts";
import { slotAt } from "../src/planner.ts";
import { errorMessage, tick } from "../src/tick.ts";
import type { InverterSettings } from "../src/deye.ts";
import { kyivToEpoch } from "../src/time.ts";

const now = kyivToEpoch("2026-12-15", 23 * 60 + 30);
const outage = { start: kyivToEpoch("2026-12-16", 6 * 60), end: kyivToEpoch("2026-12-16", 9 * 60 + 30) };
const snap = (over: Partial<Snapshot> = {}): Snapshot => ({
  now, soc: 45, loadKwNow: 0.5, solarKwNow: 0, gridKwNow: null, batteryKwNow: null, solarTodayKwh: null, gridOn: true, stale: false, settings: null,
  schedule: {
    days: [
      { date: "2026-12-15", updatedAt: null, outages: [] },
      { date: "2026-12-16", updatedAt: null, outages: [outage] },
    ],
    outages: [outage],
    knownUntil: kyivToEpoch("2026-12-17"),
    recentSequences: [],
  },
  load: () => 0.5, solar: () => 0, solarFactorToday: 0, calibration: null, warnings: [],
  ...over,
});

test("перший запуск: графік і пропозиція таблиці, нічого не записано", () => {
  const { state, messages, scheduleNews } = tick(snap(), emptyState());
  expect(scheduleNews).toContain("06:00–09:30");
  expect(messages.at(-1)).toContain("ПРОБНИЙ РЕЖИМ");
  expect(state.table).toHaveLength(6);
});

test("повторний запуск без змін мовчить", () => {
  const first = tick(snap(), emptyState());
  const second = tick(snap({ now: now + 15 * 60_000, soc: 47 }), first.state);
  expect(second.messages).toEqual([]);
});

test("світла немає поза графіком: одне попередження на годину", () => {
  const first = tick(snap({ gridOn: false }), emptyState());
  expect(first.messages.some((m) => m.includes("поза графіком"))).toBe(true);
  const again = tick(snap({ gridOn: false }), first.state);
  expect(again.messages.some((m) => m.includes("поза графіком"))).toBe(false);
});

test("світла немає поза графіком при сильному сонці: пояснює, що ймовірно висока напруга", () => {
  const sunny = tick(snap({ gridOn: false, solarKwNow: 2.8 }), emptyState());
  expect(sunny.messages).toContain(
    "⚡ Світла немає поза графіком. Панелі дають 2,8 кВт: схоже, через сусідню сонячну ферму в мережі висока напруга, і інвертор від неї відключився.",
  );
  const dim = tick(snap({ gridOn: false, solarKwNow: 1.5 }), emptyState());
  expect(dim.messages).toContain("⚡ Світла немає поза графіком.");
});

test("світло запізнюється після відключення: 20 хв мовчимо, далі кажемо, коли мали дати", () => {
  const at = (min: number) => snap({ gridOn: false, now: outage.end + min * 60_000 });
  const early = tick(at(0), emptyState());
  expect(early.messages.some((m) => m.startsWith("⚡"))).toBe(false);
  expect(tick(at(15), early.state).messages.some((m) => m.startsWith("⚡"))).toBe(false);
  const late = tick(at(30), early.state);
  expect(late.messages).toContain("⚡ Світло мали дати о 09:30, але його досі немає.");
});

test("однакова помилка не спамить", () => {
  const state = emptyState();
  expect(errorMessage(state, new Error("x"), 0)).toContain("x");
  expect(errorMessage(state, new Error("x"), 60_000)).toBeNull();
  expect(errorMessage(state, new Error("y"), 60_000)).toContain("y");
});

const settings = (soc: number): InverterSettings => ({
  slots: ["01:00", "05:00", "09:00", "13:00", "17:00", "21:00"].map((time) => ({ time, soc, gridCharge: true })),
  template: { power: 8000, voltage: 49, enableGeneration: false, enableSell: false },
  touOn: true, minSoc: 25, gridChargeAmps: 35,
});

test("наживо: порівнює з інвертором і запам'ятовує таблицю користувача", () => {
  const r = tick(snap({ settings: settings(25) }), emptyState(), { live: true });
  expect(r.write).not.toBeNull();
  expect(r.state.manualTable).toEqual(settings(25).slots);
  expect(r.messages.some((m) => m.includes("ПРОБНИЙ"))).toBe(false);
});

test("наживо: зайвий заряд не переписує частіше ніж раз на годину, нестачу — одразу", () => {
  const justWrote = { ...emptyState(), writes: [now - 10 * 60_000] };
  // 100% всюди — зайве, але минуло лише 10 хв.
  expect(tick(snap({ settings: settings(100) }), justWrote, { live: true }).write).toBeNull();
  // 25% всюди — нижче потрібного, пишемо попри обмеження.
  expect(tick(snap({ settings: settings(25) }), justWrote, { live: true }).write).not.toBeNull();
});

test("наживо без налаштувань інвертора нічого не пише", () => {
  expect(tick(snap({ settings: null }), emptyState(), { live: true }).write).toBeNull();
});

test("наживо: Time of Use вимкнено — попередження, без запису", () => {
  const r = tick(snap({ settings: { ...settings(25), touOn: false } }), emptyState(), { live: true });
  expect(r.write).toBeNull();
  expect(r.messages.some((m) => m.includes("Time of Use"))).toBe(true);
});

test("однакове попередження — не частіше разу на годину", () => {
  const warn = { warnings: ["Не вдалося прочитати налаштування інвертора: x"] };
  const first = tick(snap(warn), emptyState());
  expect(first.messages.filter((m) => m.includes("налаштування")).length).toBe(1);
  const again = tick(snap({ ...warn, now: now + 15 * 60_000 }), first.state);
  expect(again.messages.some((m) => m.includes("налаштування"))).toBe(false);
});

test("прочитані налаштування зберігаються для бота й дашборду", () => {
  const r = tick(snap({ settings: settings(60) }), emptyState());
  expect(r.state.settings?.value.minSoc).toBe(25);
  expect(r.state.settings?.at).toBe(now);
});

test("нагадування за годину до відключення — один раз, усім", () => {
  const before = outage.start - 60 * 60_000;
  const r = tick(snap({ now: before }), emptyState());
  expect(r.broadcast).toHaveLength(1);
  expect(r.broadcast[0]).toBe("⏳ О 06:00 вимкнуть світло до 09:30 (на 3 год 30 хв).\n✅ Батареї вистачить: 45% → ~33%.");
  expect(tick(snap({ now: before + 15 * 60_000 }), r.state).broadcast).toEqual([]);
  // Ще рано.
  expect(tick(snap({ now: outage.start - 75 * 60_000 }), emptyState()).broadcast).toEqual([]);
});

test("нагадування попереджає, коли не вистачить", () => {
  const r = tick(snap({ now: outage.start - 30 * 60_000, soc: 26, load: () => 3 }), emptyState());
  expect(r.broadcast[0]).toMatch(/^⏳ О 06:00 вимкнуть світло до 09:30 \(на 3 год 30 хв\)\.\n🔴 Батареї вистачить лише до 06:\d\d, з 06:\d\d до 09:30 світла не буде\.$/);
});

test("велике споживання під час відключення: тривога лише якщо втрималось, потім — відбій", () => {
  const during = (minutes: number, over: Partial<Snapshot>) =>
    snap({ now: outage.start + minutes * 60_000, gridOn: false, ...over });
  // Духовка: 4 кВт при 40% — сяде о ~07:35, а світло о 09:30.
  const first = tick(during(60, { soc: 40, loadKwNow: 4 }), emptyState());
  expect(first.broadcast).toEqual([]); // може бути чайник — чекаємо підтвердження
  const second = tick(during(75, { soc: 37, loadKwNow: 4 }), first.state);
  expect(second.broadcast).toHaveLength(1);
  expect(second.broadcast[0]).toMatch(
    /^🔴 Будинок зараз бере 4,00 кВт\. З таким споживанням батарея \(37%\) сяде о 07:\d\d, а світло дадуть о 09:30\.$/,
  );
  // Ще чверть години так само — не повторюємо в ту ж годину.
  expect(tick(during(90, { soc: 34, loadKwNow: 4 }), second.state).broadcast).toEqual([]);
  const calm = tick(during(90, { soc: 34, loadKwNow: 0.4 }), second.state);
  expect(calm.broadcast).toEqual(["✅ Споживання впало до 0,40 кВт — батареї (34%) вистачить до світла о 09:30."]);
  expect(tick(during(105, { soc: 33, loadKwNow: 0.4 }), calm.state).broadcast).toEqual([]);
});

test("коротке велике споживання (чайник) не тривожить", () => {
  const during = (minutes: number, over: Partial<Snapshot>) =>
    snap({ now: outage.start + minutes * 60_000, gridOn: false, ...over });
  const kettle = tick(during(60, { soc: 40, loadKwNow: 2.5 }), emptyState());
  expect(tick(during(75, { soc: 39, loadKwNow: 0.4 }), kettle.state).broadcast).toEqual([]);
});

const fourHours = { source: 0, parts: [{ offset: 0, duration: 4 * 3600_000 }] };
const unknownFrom = (knownUntil: number) => ({ days: [], outages: [], knownUntil, recentSequences: [fourHours] });

test("графіка немає, світло є: заряд тримаємо й після півночі, а не віддаємо до мінімуму", () => {
  const midnight = kyivToEpoch("2026-12-16");
  // 4 год по 0,55 кВт ≈ 14% + мінімум 25% + запізнення світла ≈ 1% → 45%.
  const evening = tick(snap({ soc: 45, settings: settings(25), schedule: unknownFrom(midnight) }), emptyState(), { live: true });
  for (const h of [0, 3, 6, 12]) {
    expect(slotAt(evening.write!.table, midnight + h * 3600_000)).toMatchObject({ soc: 45, gridCharge: true });
  }
  // О 03:00 графіка досі немає, а в інверторі стара таблиця «віддати до 25%»: виправляємо негайно.
  const night = tick(
    snap({ now: midnight + 3 * 3600_000, soc: 30, settings: settings(25), schedule: unknownFrom(midnight) }),
    { ...emptyState(), writes: [midnight + 2.75 * 3600_000] }, { live: true },
  );
  expect(slotAt(night.write!.table, midnight + 3 * 3600_000)).toMatchObject({ soc: 45, gridCharge: true });
});

test("графіка немає: можливе відключення, що зсувається, не спамить щочверть години", () => {
  const midnight = kyivToEpoch("2026-12-16");
  const at = (min: number) => snap({ now: midnight + min * 60_000, soc: 27, settings: settings(25), schedule: unknownFrom(midnight) });
  const first = tick(at(60), emptyState(), { live: true });
  expect(first.messages.filter((m) => m.startsWith("🔴"))).toHaveLength(1);
  expect(tick(at(75), first.state, { live: true }).messages.filter((m) => m.startsWith("🔴"))).toEqual([]);
});

test("графіка немає: за добу таблицю майже не переписує, а повідомлення зрозумілі", () => {
  const midnight = kyivToEpoch("2026-12-16");
  // Ранок важчий за ніч, тож рівні впродовж доби різні.
  const load = (ts: number) => (((ts - midnight) / 3600_000 + 24) % 24 < 7 ? 0.23 : 1);
  let state = emptyState();
  let slots = settings(25).slots;
  let writes = 0;
  const summaries: string[] = [];
  for (let t = midnight; t < midnight + 24 * 3600_000; t += 15 * 60_000) {
    const r = tick(snap({ now: t, soc: 60, load, settings: { ...settings(25), slots }, schedule: unknownFrom(midnight) }), state, { live: true });
    state = r.state;
    if (r.write) {
      writes++;
      summaries.push(r.write.summary);
      slots = r.write.table;
      state.writes.push(t);
    }
  }
  // Таблиця тримає рівні готовності майже на добу, тож за добу — щонайбільше три записи.
  expect(writes).toBeLessThanOrEqual(3);
  // Зсувних годин «можливих» відключень не називає, причину пояснює.
  for (const text of summaries) {
    expect(text).not.toContain("(можливе)");
    expect(text).toContain("батарея весь час готова до відключення (4 год)");
  }
  expect(summaries.every((t) => !t.includes("таблиця не така, як план"))).toBe(true);
});

test("графіка немає: прогноз сонця гуляє щогодини, а таблицю переписуємо не більше разу після першого запису", () => {
  const midnight = kyivToEpoch("2026-12-16");
  const load = (ts: number) => (((ts - midnight) / 3600_000 + 24) % 24 < 7 ? 0.23 : 1 + (((ts - midnight) / 3600_000) % 24 < 9 ? 0.2 : 0));
  let state = emptyState();
  let slots = settings(25).slots;
  let writes = 0;
  for (let t = midnight; t < midnight + 24 * 3600_000; t += 15 * 60_000) {
    const hour = Math.floor((t - midnight) / 3600_000);
    const factor = 1 + (hour % 2 === 0 ? 0.08 : -0.08);
    const solar = (ts: number) => {
      const h = ((ts - midnight) / 3600_000 + 24) % 24;
      return h >= 9 && h < 15 ? 2 * factor : 0;
    };
    const r = tick(snap({ now: t, soc: 60, load, solar, settings: { ...settings(25), slots }, schedule: unknownFrom(midnight) }), state, { live: true });
    state = r.state;
    if (r.write) {
      writes++;
      slots = r.write.table;
      state.writes.push(t);
    }
  }
  expect(writes).toBeLessThanOrEqual(2);
});

test("/full: дозаряд до 100% негайно, а коли заповнилась чи минув термін — звичайний режим", () => {
  const until = kyivToEpoch("2026-12-16", 23 * 60);
  const charging = tick(snap({ soc: 55, settings: settings(25), fullUntil: until }), emptyState(), { live: true });
  expect(slotAt(charging.write!.table, now)).toMatchObject({ soc: 100, gridCharge: true });
  expect(charging.fullDone).toBe(false);
  const full = tick(snap({ soc: 100, settings: settings(25), fullUntil: until }), emptyState(), { live: true });
  expect(full.fullDone).toBe(true);
  expect(full.messages).toContain("🔋 Батарею заряджено до 100%.");
  expect(slotAt(full.write!.table, now).soc).toBeLessThan(100);
  const late = tick(snap({ now: until, soc: 90, settings: settings(25), fullUntil: until }), emptyState(), { live: true });
  expect(late.fullDone).toBe(true);
  expect(late.messages).toContain("🔋 До 100% зарядити не встиг: зараз 90%.");
  expect(tick(snap(), emptyState()).fullDone).toBe(false);
  // Графіка немає: рівні готовності до відключення не скасовують /full.
  const unknown = tick(snap({ soc: 55, settings: settings(25), fullUntil: until, schedule: unknownFrom(now) }), emptyState(), { live: true });
  expect(slotAt(unknown.write!.table, now)).toMatchObject({ soc: 100, gridCharge: true });
});
