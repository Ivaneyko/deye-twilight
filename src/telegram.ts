import { createHash } from "node:crypto";

/** html — розмітка Telegram (<b>, <pre>); текст з даних тоді має бути екранований. */
export type Notify = (text: string, options?: { html?: boolean }) => Promise<void>;

/**
 * Секрет вебхука виводимо з токена бота: окрема змінна не потрібна,
 * а підробити запит без токена не вийде.
 */
export function webhookSecret(): string {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("Не задано TELEGRAM_BOT_TOKEN");
  return createHash("sha256").update(`webhook:${token}`).digest("hex");
}

export async function setWebhook(url: string): Promise<void> {
  const res = await fetch(api("setWebhook"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      url,
      secret_token: webhookSecret(),
      allowed_updates: ["message"],
      drop_pending_updates: true,
    }),
    signal: AbortSignal.timeout(10_000),
  });
  const body = (await res.json()) as { ok: boolean; description?: string };
  if (!body.ok) throw new Error(`Telegram: ${body.description ?? res.status}`);
  // Меню: усім — лише перегляд, власнику — ще й керування.
  const view = [
    { command: "status", description: "Батарея, світло і наступне відключення" },
    { command: "dashboard", description: "Посилання на дашборд" },
  ];
  const control = [
    { command: "stop", description: "Поставити автоматику на паузу" },
    { command: "start", description: "Увімкнути автоматику" },
  ];
  const setCommands = async (commands: typeof view, scope: object) => {
    const r = await fetch(api("setMyCommands"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ commands, scope }),
      signal: AbortSignal.timeout(10_000),
    });
    const b = (await r.json()) as { ok: boolean; description?: string };
    if (!b.ok) throw new Error(`Telegram: ${b.description ?? r.status}`);
  };
  await setCommands(view, { type: "default" });
  await setCommands([...view, ...control], { type: "chat", chat_id: Number(ownerChat()) });
}

const api = (method: string) => {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error("Не задано TELEGRAM_BOT_TOKEN");
  return `https://api.telegram.org/bot${token}/${method}`;
};

const ownerChat = () => {
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!chatId) throw new Error("Не задано TELEGRAM_CHAT_ID: напиши боту /start і запусти `bun run telegram`");
  return chatId;
};

/** Чати з доступом лише на перегляд (TELEGRAM_VIEWER_IDS, через кому). */
export const viewerChats = () =>
  (process.env.TELEGRAM_VIEWER_IDS ?? "").split(",").map((s) => s.trim()).filter(Boolean);

/** Надсилання в чат; за замовчуванням — власнику (сповіщення автоматики). */
export function telegram(chatId: string = ownerChat()): Notify {
  return async (text, options) => {
    const res = await fetch(api("sendMessage"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
        ...(options?.html ? { parse_mode: "HTML" } : {}),
      }),
      signal: AbortSignal.timeout(10_000),
    });
    // Токен у тексті помилки не показуємо.
    if (!res.ok) throw new Error(`Telegram: HTTP ${res.status}`);
  };
}

/** Чати, з яких писали боту (для налаштування TELEGRAM_CHAT_ID). */
export async function recentChats(): Promise<{ id: number; name: string }[]> {
  const res = await fetch(api("getUpdates"), { signal: AbortSignal.timeout(10_000) });
  if (res.status === 409) {
    throw new Error("Бот уже працює через вебхук: TELEGRAM_CHAT_ID дивись у .env або на Vercel");
  }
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
