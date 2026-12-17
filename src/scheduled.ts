import { runOnce } from "./run.ts";
import { telegram, viewerChats, type Notify } from "./telegram.ts";

/** Запуск автоматики за розкладом: повідомлення власнику, нагадування й зміни графіка — усім. */
export async function scheduledRun(trigger: "precise" | "fallback"): Promise<string[]> {
  let notify: Notify;
  try {
    notify = telegram();
  } catch (e) {
    // Без Telegram повідомити нікуди: хоча б у лог Vercel.
    console.error(`Telegram не налаштовано: ${(e as Error).message}`);
    throw e;
  }
  // Збій одного чату глядача не заважає іншим.
  const broadcast: Notify = async (text, options) => {
    await notify(text, options);
    for (const chat of viewerChats()) await telegram(chat)(text, options).catch((e) => console.error(e));
  };
  return runOnce(notify, { broadcast, trigger });
}
