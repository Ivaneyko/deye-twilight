import { createHash } from "node:crypto";

export type InlineKeyboard = { text: string; callback_data?: string; url?: string }[][];

export interface SendOptions {
  /** Розмітка Telegram HTML (<b>, <pre>); текст з даних тоді має бути екранований. */
  html?: boolean;
  /** Кнопки під повідомленням. */
  keyboard?: InlineKeyboard;
}

export type Notify = (text: string, options?: SendOptions) => Promise<void>;

const body = (text: string, options?: SendOptions) => ({
  text,
  disable_web_page_preview: true,
  ...(options?.html ? { parse_mode: "HTML" } : {}),
  ...(options?.keyboard ? { reply_markup: { inline_keyboard: options.keyboard } } : {}),
});

async function call(method: string, payload: object): Promise<{ ok: boolean; description?: string }> {
  const res = await fetch(api(method), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10_000),
  });
  return (await res.json()) as { ok: boolean; description?: string };
}

/** Замінює текст повідомлення (кнопка «Оновити»). Якщо нічого не змінилося — не помилка. */
export async function editMessage(chatId: string, messageId: number, text: string, options?: SendOptions) {
  const r = await call("editMessageText", { chat_id: chatId, message_id: messageId, ...body(text, options) });
  if (!r.ok && !r.description?.includes("not modified")) throw new Error(`Telegram: ${r.description}`);
}

/** Прибирає «годинник» з натиснутої кнопки; text — коротка спливна підказка. */
export async function answerCallback(id: string, text?: string) {
  await call("answerCallbackQuery", { callback_query_id: id, ...(text ? { text } : {}) }).catch(() => {});
}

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
      allowed_updates: ["message", "callback_query"],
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
    { command: "inverter", description: "Налаштування інвертора" },
  ];
  const control = [
    { command: "full", description: "Зарядити батарею до 100% сьогодні" },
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
      body: JSON.stringify({ chat_id: chatId, ...body(text, options) }),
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
