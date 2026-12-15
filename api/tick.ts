import { handleSchedule } from "@vercel/schedules";
import { runOnce } from "../src/run.ts";
import { telegram } from "../src/telegram.ts";

export const POST = handleSchedule(async (metadata) => {
  const messages = await runOnce(telegram());
  console.log(`${metadata.name} ${metadata.scheduledAt.toISOString()}: ${messages.length} повідомлень`);
});
