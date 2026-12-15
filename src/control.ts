import { Deye } from "./deye.ts";
import type { TouSlot } from "./planner.ts";
import { sameTable, validateTable } from "./tou.ts";

export interface ApplyResult {
  ok: boolean;
  /** Що пішло не так, людською мовою. */
  problem?: string;
  /**
   * true — збій зв'язку (наприклад, роутер без світла): можна спробувати пізніше.
   * false — інвертор відхилив або записав не те: потрібна людина.
   */
  retryable?: boolean;
}

export type Apply = (slots: TouSlot[]) => Promise<ApplyResult>;

/**
 * Записує таблицю в інвертор і перевіряє, що вона справді там.
 * Не кидає помилок: результат завжди повертається, щоб його повідомити.
 */
export const applyTable: Apply = async (slots) => {
  try {
    const deye = await Deye.connect();
    const before = await deye.settings();
    if (!before.touOn) return { ok: false, problem: "Time of Use в інверторі вимкнено", retryable: false };
    try {
      validateTable(slots, before.minSoc);
    } catch (e) {
      return { ok: false, problem: `таблиця не пройшла перевірку: ${(e as Error).message}`, retryable: false };
    }
    if (sameTable(before.slots, slots)) return { ok: true };
    await deye.writeTou(slots, before.template);
    const after = await deye.settings();
    if (!sameTable(after.slots, slots)) {
      return { ok: false, problem: "після запису в інверторі інша таблиця, ніж надіслана", retryable: false };
    }
    return { ok: true };
  } catch (e) {
    const message = (e as Error).message;
    return { ok: false, problem: message, retryable: !message.includes("відхилив") };
  }
};
