import { config } from "./config.ts";
import { applyTable, type Apply } from "./control.ts";
import { snapshot } from "./engine.ts";
import { defaultStore, type State, type Store } from "./state.ts";
import type { Notify } from "./telegram.ts";
import { errorMessage, tick } from "./tick.ts";

/** Спільне для Vercel і локального запуску: стан, дані, крок, запис, повідомлення. */
export async function runOnce(
  notify: Notify,
  { live = config.live, apply = applyTable }: { live?: boolean; apply?: Apply } = {},
): Promise<string[]> {
  // Помилки налаштування (немає Redis тощо) теж мають дійти в Telegram.
  let store: Store;
  let state: State;
  let paused: boolean;
  try {
    store = defaultStore();
    [state, paused] = await Promise.all([store.load(), store.isPaused()]);
  } catch (e) {
    await notify(`⚠️ Автоматика не може запуститися: ${(e as Error).message}`).catch(() => {});
    throw e;
  }
  try {
    const snap = await snapshot(state);
    const result = tick(snap, state, { paused, live });
    result.state.lastError = null;
    const messages = [...snap.warnings.map((w) => `⚠️ ${w}`), ...result.messages];

    if (result.write) {
      const outcome = await apply(result.write.table);
      if (outcome.ok) {
        result.state.table = result.write.table;
        result.state.writes.push(snap.now);
        messages.push(`✍️ Записав в інвертор і перевірив:\n${result.write.summary}`);
      } else if (outcome.retryable) {
        const key = `writefail:${Math.floor(snap.now / 3600_000)}`;
        if (!result.state.alerts[key]) {
          result.state.alerts[key] = snap.now;
          messages.push(`📡 Не вдалося зв'язатися з інвертором для запису (${outcome.problem}). Спробую в наступному запуску.`);
        }
      } else {
        // Не знаємо, що в інверторі: зупиняємось і кличемо людину, а не пробуємо щочверть години.
        await store.setPaused(true);
        messages.push(
          `⚠️ Не вдалося записати таблицю: ${outcome.problem}.\n` +
            "Автоматику поставлено на паузу. Перевір інвертор і надішли /start, щоб продовжити.",
        );
      }
    }

    for (const text of messages) await notify(text);
    await store.save(result.state);
    return messages;
  } catch (e) {
    const text = errorMessage(state, e as Error, Date.now());
    await store.save(state);
    if (text) await notify(text).catch(() => {});
    throw e;
  }
}
