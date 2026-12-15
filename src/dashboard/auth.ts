import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/** Скільки діє посилання з /dashboard. */
export const LINK_DAYS = 30;

/** Ключ виводимо з токена бота: перевипуск токена анулює всі посилання. */
function key(): Buffer {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("Не задано TELEGRAM_BOT_TOKEN");
  return createHash("sha256").update(`dashboard:${token}`).digest();
}

const sign = (payload: string) => createHmac("sha256", key()).update(payload).digest("base64url");

/** "<термін у секундах, base36>.<підпис>" */
export function dashboardToken(expiresAt: number): string {
  const payload = Math.floor(expiresAt / 1000).toString(36);
  return `${payload}.${sign(payload)}`;
}

export function verifyDashboardToken(token: string | null, now: number): boolean {
  const [payload, signature] = token?.split(".") ?? [];
  if (!payload || !signature || !/^[0-9a-z]+$/.test(payload)) return false;
  const expected = Buffer.from(sign(payload));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return false;
  return parseInt(payload, 36) * 1000 > now;
}
