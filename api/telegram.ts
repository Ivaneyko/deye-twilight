import { handleCommand } from "../src/bot.ts";
import { snapshot } from "../src/engine.ts";
import { defaultStore } from "../src/state.ts";
import { telegram, webhookSecret } from "../src/telegram.ts";

interface Update {
  message?: { chat: { id: number }; text?: string };
}

/** Вебхук Telegram. Відповідаємо лише власнику: решту мовчки ігноруємо. */
export async function POST(request: Request): Promise<Response> {
  if (request.headers.get("x-telegram-bot-api-secret-token") !== webhookSecret()) {
    return new Response("forbidden", { status: 403 });
  }
  const update = (await request.json()) as Update;
  const message = update.message;
  if (!message?.text || String(message.chat.id) !== process.env.TELEGRAM_CHAT_ID) {
    return new Response("ok");
  }

  const reply = telegram();
  try {
    // Публічна адреса продакшну (системна змінна Vercel), інакше — адреса запиту.
    const host = process.env.VERCEL_PROJECT_PRODUCTION_URL ?? new URL(request.url).host;
    const text = await handleCommand(message.text, { store: defaultStore(), snapshot, baseUrl: `https://${host}` });
    await reply(text, { html: true });
  } catch (e) {
    await reply(`⚠️ Не вдалося виконати команду: ${(e as Error).message}`).catch(() => {});
  }
  // Завжди 200, інакше Telegram надсилатиме те саме повідомлення знову.
  return new Response("ok");
}
