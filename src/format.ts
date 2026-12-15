import { kyivDate, kyivTime } from "./time.ts";

export const pct = (n: number) => `${Math.round(n)}%`;
export const day = (ts: number) => kyivDate(ts).slice(5).split("-").reverse().join(".");
export const clock = (ts: number, isEnd = false) => {
  const t = kyivTime(ts);
  return isEnd && t === "00:00" ? "24:00" : t;
};
export const range = (a: number, b: number) => `${day(a)} ${clock(a)}–${clock(b, true)}`;
