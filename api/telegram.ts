import { handleCommand, inverterText, statusKeyboard, statusText, type Role } from "../src/bot.ts";
import { config } from "../src/config.ts";
import { snapshot } from "../src/engine.ts";
import { defaultStore } from "../src/state.ts";
import { answerCallback, editMessage, telegram, viewerChats, webhookSecret } from "../src/telegram.ts";

interface Update {
  message?: {
    chat: { id: number };
    from?: { first_name?: string; last_name?: string; username?: string };
    text?: string;
  };
  /** Натискання кнопки під повідомленням. */
  callback_query?: { id: string; data?: string; message?: { chat: { id: number }; message_id: number } };
}

const roleOf = (chatId: string): Role | null =>
  chatId === process.env.TELEGRAM_CHAT_ID ? "owner" : viewerChats().includes(chatId) ? "viewer" : null;

/**
 * Вебхук Telegram. Власник (TELEGRAM_CHAT_ID) керує всім, глядачі
 * (TELEGRAM_VIEWER_IDS) бачать /status, /dashboard і /inverter. Решті не відповідаємо,
 * а власнику раз на добу кажемо, хто писав, — щоб міг дати доступ.
 */
export async function POST(request: Request): Promise<Response> {
  if (request.headers.get("x-telegram-bot-api-secret-token") !== webhookSecret()) {
    return new Response("forbidden", { status: 403 });
  }
  const update = (await request.json()) as Update;
  // Публічна адреса продакшну (системна змінна Vercel), інакше — адреса запиту.
  const baseUrl = `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL ?? new URL(request.url).host}`;
  const store = defaultStore();

  const callback = update.callback_query;
  if (callback?.message) {
    const chatId = String(callback.message.chat.id);
    const role = roleOf(chatId);
    if (!role) {
      await answerCallback(callback.id);
      return new Response("ok");
    }
    try {
      const state = await store.load();
      const snap = await snapshot(state, { readSettings: false, fullUntil: await store.fullUntil() });
      if (callback.data === "inverter") {
        await answerCallback(callback.id);
        await telegram(chatId)(inverterText(snap, state, config.live), { html: true });
      } else {
        const paused = await store.isPaused();
        const text = statusText(snap, paused, config.live, role);
        await editMessage(chatId, callback.message.message_id, text, {
          html: true,
          keyboard: statusKeyboard(baseUrl, Date.now()),
        });
        await answerCallback(callback.id, "Оновлено");
      }
    } catch (e) {
      await answerCallback(callback.id, `Не вдалося: ${(e as Error).message}`.slice(0, 190));
    }
    return new Response("ok");
  }

  const message = update.message;
  if (!message?.text) return new Response("ok");
  const chatId = String(message.chat.id);
  const role = roleOf(chatId);

  if (!role) {
    if (await store.firstSeenToday(`chat:${chatId}`).catch(() => false)) {
      const who = [message.from?.first_name, message.from?.last_name].filter(Boolean).join(" ") || "без імені";
      const username = message.from?.username ? ` (@${message.from.username})` : "";
      await telegram()(
        `👤 Боту написав незнайомий чат: ${who}${username}, номер ${chatId}.\n` +
          "Щоб дати доступ лише на перегляд (/status, /dashboard, /inverter), додай цей номер у змінну " +
          "TELEGRAM_VIEWER_IDS на Vercel (кілька — через кому) і зроби Redeploy.",
      ).catch(() => {});
    }
    return new Response("ok");
  }

  const reply = telegram(chatId);
  try {
    const text = await handleCommand(message.text, { store, snapshot, role, baseUrl });
    const isStatus = message.text.trim().toLowerCase().startsWith("/status");
    await reply(text, { html: true, ...(isStatus ? { keyboard: statusKeyboard(baseUrl, Date.now()) } : {}) });
  } catch (e) {
    await reply(`⚠️ Не вдалося виконати команду: ${(e as Error).message}`).catch(() => {});
  }
  // Завжди 200, інакше Telegram надсилатиме те саме повідомлення знову.
  return new Response("ok");
}
