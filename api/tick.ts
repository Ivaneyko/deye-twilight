import { handleSchedule } from "@vercel/schedules";
import { scheduledRun } from "../src/scheduled.ts";

/**
 * Запасний розклад Vercel. На Hobby він зсуває кожен запуск на випадкові 0–15 хв,
 * тому основні запуски точно о :00/:15/:30/:45 робить QStash (api/qstash.ts);
 * поки ті працюють, цей запуск нічого не робить.
 */
export const POST = handleSchedule(async (metadata) => {
  const messages = await scheduledRun("fallback");
  console.log(`${metadata.name} ${metadata.scheduledAt.toISOString()}: ${messages.length} повідомлень`);
});
