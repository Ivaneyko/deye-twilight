import { createHash } from "node:crypto";
import { Receiver } from "@upstash/qstash";
import { waitUntil } from "@vercel/functions";
import { scheduledRun } from "../src/scheduled.ts";
import { defaultStore } from "../src/state.ts";

/**
 * Точний запуск автоматики о :00/:15/:30/:45 від розкладу QStash
 * (створює `bun src/cli.ts qstash <адреса>`). Адреса публічна, тому приймаємо лише
 * запити з підписом QStash і кожен підпис лише раз.
 */
export async function POST(request: Request): Promise<Response> {
  const signature = request.headers.get("upstash-signature");
  const body = await request.text();
  const receiver = new Receiver({
    currentSigningKey: process.env.QSTASH_CURRENT_SIGNING_KEY,
    nextSigningKey: process.env.QSTASH_NEXT_SIGNING_KEY,
    devMode: false,
  });
  try {
    if (!signature) throw new Error("немає підпису");
    // Підпис прив'язаний до адреси, на яку створено розклад: продакшн-адреса проєкту.
    await receiver.verify({ signature, body, url: `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}/api/qstash` });
  } catch (e) {
    console.error(`QStash: запит відхилено (${(e as Error).message})`);
    return new Response("forbidden", { status: 403 });
  }
  const id = createHash("sha256").update(signature).digest("hex").slice(0, 32);
  if (!(await defaultStore().firstSeenToday(`qstash:${id}`))) return new Response("repeat");

  // Відповідаємо одразу, а працюємо далі у фоні (до maxDuration), щоб QStash не чекав.
  waitUntil(
    scheduledRun("precise").then(
      (messages) => console.log(`qstash: ${messages.length} повідомлень`),
      (e) => console.error(e),
    ),
  );
  return new Response("accepted", { status: 202 });
}
