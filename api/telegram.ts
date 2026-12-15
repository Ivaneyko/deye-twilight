import { handleCommand, type Role } from "../src/bot.ts";
import { snapshot } from "../src/engine.ts";
import { defaultStore } from "../src/state.ts";
import { telegram, viewerChats, webhookSecret } from "../src/telegram.ts";

interface Update {
  message?: {
    chat: { id: number };
    from?: { first_name?: string; last_name?: string; username?: string };
    text?: string;
  };
}

/**
 * Вебхук Telegram. Власник (TELEGRAM_CHAT_ID) керує всім, глядачі
 * (TELEGRAM_VIEWER_IDS) бачать /status і /dashboard. Решті не відповідаємо,
 * а власнику раз на добу кажемо, хто писав, — щоб міг дати доступ.
 */
export async function POST(request: Request): Promise<Response> {
  if (request.headers.get("x-telegram-bot-api-secret-token") !== webhookSecret()) {
    return new Response("forbidden", { status: 403 });
  }
  const message = ((await request.json()) as Update).message;
  if (!message?.text) return new Response("ok");

  const chatId = String(message.chat.id);
  const role: Role | null =
    chatId === process.env.TELEGRAM_CHAT_ID ? "owner" : viewerChats().includes(chatId) ? "viewer" : null;
  const store = defaultStore();

  if (!role) {
    if (await store.firstSeenToday(`chat:${chatId}`).catch(() => false)) {
      const who = [message.from?.first_name, message.from?.last_name].filter(Boolean).join(" ") || "без імені";
      const username = message.from?.username ? ` (@${message.from.username})` : "";
      await telegram()(
        `👤 Боту написав незнайомий чат: ${who}${username}, номер ${chatId}.\n` +
          "Щоб дати доступ лише на перегляд (/status і /dashboard), додай цей номер у змінну " +
          "TELEGRAM_VIEWER_IDS на Vercel (кілька — через кому) і зроби Redeploy.",
      ).catch(() => {});
    }
    return new Response("ok");
  }

  const reply = telegram(chatId);
  try {
    // Публічна адреса продакшну (системна змінна Vercel), інакше — адреса запиту.
    const host = process.env.VERCEL_PROJECT_PRODUCTION_URL ?? new URL(request.url).host;
    const text = await handleCommand(message.text, { store, snapshot, role, baseUrl: `https://${host}` });
    await reply(text, { html: true });
  } catch (e) {
    await reply(`⚠️ Не вдалося виконати команду: ${(e as Error).message}`).catch(() => {});
  }
  // Завжди 200, інакше Telegram надсилатиме те саме повідомлення знову.
  return new Response("ok");
}
