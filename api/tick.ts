import { handleSchedule } from "@vercel/schedules";
import { runOnce } from "../src/run.ts";
import { telegram, viewerChats, type Notify } from "../src/telegram.ts";

export const POST = handleSchedule(async (metadata) => {
  let notify: Notify;
  try {
    notify = telegram();
  } catch (e) {
    // Без Telegram повідомити нікуди: хоча б у лог Vercel.
    console.error(`Telegram не налаштовано: ${(e as Error).message}`);
    throw e;
  }
  // Нагадування про відключення — і власнику, і глядачам; збій одного чату не заважає іншим.
  const broadcast: Notify = async (text, options) => {
    await notify(text, options);
    for (const chat of viewerChats()) await telegram(chat)(text, options).catch((e) => console.error(e));
  };
  const messages = await runOnce(notify, { broadcast });
  console.log(`${metadata.name} ${metadata.scheduledAt.toISOString()}: ${messages.length} повідомлень`);
});
