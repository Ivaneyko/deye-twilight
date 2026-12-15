import { handleSchedule } from "@vercel/schedules";
import { runOnce } from "../src/run.ts";
import { telegram, type Notify } from "../src/telegram.ts";

export const POST = handleSchedule(async (metadata) => {
  let notify: Notify;
  try {
    notify = telegram();
  } catch (e) {
    // Без Telegram повідомити нікуди: хоча б у лог Vercel.
    console.error(`Telegram не налаштовано: ${(e as Error).message}`);
    throw e;
  }
  const messages = await runOnce(notify);
  console.log(`${metadata.name} ${metadata.scheduledAt.toISOString()}: ${messages.length} повідомлень`);
});
