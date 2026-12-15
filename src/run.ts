import { snapshot } from "./engine.ts";
import { defaultStore } from "./state.ts";
import type { Notify } from "./telegram.ts";
import { errorMessage, tick } from "./tick.ts";

/** Спільне для Vercel і локального запуску: стан, дані, крок, повідомлення. */
export async function runOnce(notify: Notify): Promise<string[]> {
  const store = defaultStore();
  const [state, paused] = await Promise.all([store.load(), store.isPaused()]);
  try {
    const snap = await snapshot(state.loadProfile);
    const result = tick(snap, state, paused);
    result.state.lastError = null;
    const messages = [...snap.warnings.map((w) => `⚠️ ${w}`), ...result.messages];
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
