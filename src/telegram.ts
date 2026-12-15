export type Notify = (text: string) => Promise<void>;

const api = (method: string) => {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("Не задано TELEGRAM_BOT_TOKEN");
  return `https://api.telegram.org/bot${token}/${method}`;
};

export function telegram(): Notify {
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!chatId) throw new Error("Не задано TELEGRAM_CHAT_ID: напиши боту /start і запусти `bun run telegram`");
  return async (text) => {
    const res = await fetch(api("sendMessage"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(10_000),
    });
    // Токен у тексті помилки не показуємо.
    if (!res.ok) throw new Error(`Telegram: HTTP ${res.status}`);
  };
}

/** Чати, з яких писали боту (для налаштування TELEGRAM_CHAT_ID). */
export async function recentChats(): Promise<{ id: number; name: string }[]> {
  const res = await fetch(api("getUpdates"), { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Telegram: HTTP ${res.status}`);
  const { result = [] } = (await res.json()) as {
    result?: { message?: { chat: { id: number; first_name?: string; title?: string } } }[];
  };
  const chats = new Map<number, string>();
  for (const u of result) {
    const chat = u.message?.chat;
    if (chat) chats.set(chat.id, chat.title ?? chat.first_name ?? "");
  }
  return [...chats].map(([id, name]) => ({ id, name }));
}
