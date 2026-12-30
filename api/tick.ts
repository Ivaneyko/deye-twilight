import { handleSchedule } from "@vercel/schedules";
import { scheduledRun } from "../src/scheduled.ts";

/**
 * Запасний розклад Vercel, щогодини (на Hobby зсуває запуск на випадкові 0–15 хв).
 * Основні запуски точно о :00/:15/:30/:45 робить QStash (api/qstash.ts); поки ті
 * працюють, цей нічого не робить. Щочверть години він лише будив би функцію даремно.
 */
export const POST = handleSchedule(async (metadata) => {
  const messages = await scheduledRun("fallback");
  console.log(`${metadata.name} ${metadata.scheduledAt.toISOString()}: ${messages.length} повідомлень`);
});
