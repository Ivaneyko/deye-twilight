import { config } from "./config.ts";
import { clock, day } from "./format.ts";
import { addDays, kyivDate } from "./time.ts";

/** Екранування для розмітки Telegram HTML. */
export const esc = (s: string) => s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!);

/** Число з комою. */
export const n = (value: number, digits = 1) => value.toFixed(digits).replace(".", ",");

/** "сьогодні 12:30–15:00", "завтра 00:00–04:30", інакше з датою. */
export function when(start: number, end: number, now: number): string {
  const today = kyivDate(now);
  const date = kyivDate(start);
  const dayWord = date === today ? "сьогодні" : date === addDays(today, 1) ? "завтра" : day(start);
  return `${dayWord} ${clock(start)}–${clock(end, true)}`;
}

/** "35 хв", "2 год 15 хв", "понад добу". */
export function duration(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes >= 24 * 60) return "понад добу";
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (!h) return `${m} хв`;
  return m ? `${h} год ${m} хв` : `${h} год`;
}

/** кВт·год → частка батареї, щоб було зрозуміло без одиниць. */
export const share = (kwh: number) => `≈${Math.round((kwh / config.battery.capacityKwh) * 100)}% батареї`;

/** На скільки вистачить батареї до мінімуму, якщо споживання не зміниться. */
export function runtimeMs(soc: number, minSoc: number, loadKw: number): number {
  const usable = (Math.max(0, soc - minSoc) / 100) * config.battery.capacityKwh * config.battery.dischargeEfficiency;
  return (usable / Math.max(0.05, loadKw + config.idleKw)) * 3600_000;
}
