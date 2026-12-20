import { createHash } from "node:crypto";
import type { Sample } from "./calibration.ts";
import type { TouSlot } from "./planner.ts";

/** Клієнт Deye Cloud. Навмисно лише читання: команд інвертору тут немає. */
const BASE = "https://eu1-developer.deyecloud.com/v1.0";

export interface StationNow {
  soc: number;
  loadKw: number;
  solarKw: number;
  /** Плюс — беремо з мережі, мінус — віддаємо; null, якщо Deye не повідомив. */
  gridKw: number | null;
  /** Плюс — батарея розряджається, мінус — заряджається; null, якщо Deye не повідомив. */
  batteryKw: number | null;
  /** Скільки панелі дали від початку доби, кВт·год. */
  solarTodayKwh: number | null;
  /** За напругою на вході; null, якщо інвертор її не повідомив. */
  gridOn: boolean | null;
  updatedAt: number | null;
}

/** Поля проміжку Time of Use, які ми не змінюємо, а переносимо як є. */
export interface SlotTemplate {
  power: number;
  voltage: number;
  enableGeneration: boolean;
  enableSell: boolean;
}

export interface InverterSettings {
  slots: TouSlot[];
  template: SlotTemplate;
  touOn: boolean;
  minSoc: number;
  gridChargeAmps: number;
}


export interface DayEnergy {
  date: string;
  consumptionKwh: number;
  purchaseKwh: number;
  generationKwh: number;
}

/** API повертає час то секундами, то рядком із числом, то ISO. */
export function parseTimestamp(value: unknown): number | null {
  if (value == null || value === "") return null;
  const n = Number(value);
  if (Number.isFinite(n)) return n < 1e11 ? n * 1000 : n;
  const parsed = Date.parse(String(value));
  return Number.isNaN(parsed) ? null : parsed;
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Не задано ${name}. Скопіюй .env.example у .env і заповни.`);
  return value;
}

/** Ліміт запитів Deye та зайнятий інвертор: варто зачекати й повторити. */
const RETRYABLE = new Set(["1001001", "2104004"]);

async function post<T>(path: string, body: unknown, token?: string, attempt = 1): Promise<T> {
  try {
    return await postOnce<T>(path, body, token);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (attempt >= 4 || !code || !RETRYABLE.has(code)) throw e;
    await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    return post<T>(path, body, token, attempt + 1);
  }
}

async function postOnce<T>(path: string, body: unknown, token?: string): Promise<T> {
  const res = await fetch(BASE + path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  // Query містить appId, тому в помилку його не пишемо.
  const name = path.split("?")[0];
  if (res.status === 429) throw Object.assign(new Error(`Deye ${name}: HTTP 429`), { code: "1001001" });
  if (!res.ok) throw new Error(`Deye ${name}: HTTP ${res.status}`);
  const data = (await res.json()) as { success?: boolean; code?: string; msg?: string };
  if (!data.success) {
    throw Object.assign(new Error(`Deye ${name}: ${data.msg ?? "помилка"} (код ${data.code})`), { code: data.code });
  }
  return data as T;
}

interface HistoryItem {
  timeStamp?: unknown;
  consumptionPower?: number | null;
  generationPower?: number | null;
  batterySOC?: number | null;
  year?: number;
  month?: number;
  day?: number;
  consumptionValue?: number | null;
  purchaseValue?: number | null;
  generationValue?: number | null;
}

export class Deye {
  private constructor(
    private readonly token: string,
    private readonly stationId: number,
    private readonly inverterSn: string,
  ) {}

  static async connect(): Promise<Deye> {
    const auth = await post<{ accessToken: string }>(
      `/account/token?appId=${encodeURIComponent(env("DEYE_APP_ID"))}`,
      {
        appSecret: env("DEYE_APP_SECRET"),
        email: env("DEYE_EMAIL"),
        password: createHash("sha256").update(env("DEYE_PASSWORD")).digest("hex"),
      },
    );
    const token = auth.accessToken.replace(/^bearer\s+/i, "");

    const { stationList = [] } = await post<{
      stationList?: { id: number; name: string; deviceListItems?: { deviceSn: string }[] }[];
    }>("/station/listWithDevice", { page: 1, size: 20, deviceType: "INVERTER" }, token);
    const wanted = process.env.DEYE_STATION_ID;
    const matches = wanted ? stationList.filter((s) => String(s.id) === wanted) : stationList;
    const station = matches[0];
    if (matches.length !== 1 || !station) {
      const names = stationList.map((s) => `${s.id} (${s.name})`).join(", ") || "жодної";
      throw new Error(`Потрібна рівно одна станція, знайдено: ${names}. Задай DEYE_STATION_ID.`);
    }
    const sn = station.deviceListItems?.[0]?.deviceSn;
    if (!sn) throw new Error("На станції не знайдено інвертора");
    return new Deye(token, station.id, sn);
  }

  async now(): Promise<StationNow> {
    const station = post<{
      batterySOC?: number | null;
      consumptionPower?: number | null;
      generationPower?: number | null;
      wirePower?: number | null;
      batteryPower?: number | null;
      lastUpdateTime?: unknown;
    }>("/station/latest", { stationId: this.stationId }, this.token);
    const device = post<{
      deviceDataList?: { dataList?: { key: string; value: string }[] }[];
    }>("/device/latest", { deviceList: [this.inverterSn] }, this.token);
    const [d, { deviceDataList }] = await Promise.all([station, device]);
    const point = (key: string) => deviceDataList?.[0]?.dataList?.find((x) => x.key === key)?.value;
    const voltage = point("GridVoltageL1L2");
    const pvToday = point("PVDailyPowerGenerationActive") ?? point("DailyActiveProduction");

    if (d.batterySOC == null) throw new Error("Deye не повернув заряд батареї");
    return {
      soc: d.batterySOC,
      loadKw: (d.consumptionPower ?? 0) / 1000,
      solarKw: (d.generationPower ?? 0) / 1000,
      gridKw: d.wirePower == null ? null : d.wirePower / 1000,
      batteryKw: d.batteryPower == null ? null : d.batteryPower / 1000,
      solarTodayKwh: pvToday == null || !Number.isFinite(Number(pvToday)) ? null : Number(pvToday),
      gridOn: voltage == null ? null : Number(voltage) > 100,
      updatedAt: parseTimestamp(d.lastUpdateTime),
    };
  }

  /**
   * Запитує налаштування в самого інвертора (команда читання, нічого не змінює).
   * Відповідь приходить асинхронно, зазвичай за кілька секунд, але стік виконує
   * команди по черзі, тож якщо черга зайнята — чекаємо до ~45 с.
   */
  async settings(): Promise<InverterSettings> {
    const { orderId } = await post<{ orderId: number }>(
      "/strategy/dynamicControl/read",
      { deviceSn: this.inverterSn },
      this.token,
    );
    let lastError: unknown;
    for (let attempt = 0; attempt < 15; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      try {
        const d = await post<{
          timeUseSettingItems?:
            | ({ time: string; soc: number; enableGridCharge: boolean } & Partial<SlotTemplate>)[]
            | null;
          touAction?: string;
          gridChargeAction?: string;
          gridChargeAmpere?: number;
          battLow?: number;
        }>("/strategy/dynamicControl/readResult", { orderId }, this.token);
        if (!d.timeUseSettingItems?.length || d.battLow == null) continue;
        const first = d.timeUseSettingItems[0]!;
        return {
          template: {
            power: first.power ?? 8000,
            voltage: first.voltage ?? 49,
            enableGeneration: first.enableGeneration ?? false,
            enableSell: first.enableSell ?? false,
          },
          slots: d.timeUseSettingItems.map((s) => ({
            time: s.time,
            soc: s.soc,
            gridCharge: s.enableGridCharge && d.gridChargeAction === "on",
          })),
          touOn: d.touAction === "on",
          minSoc: d.battLow,
          gridChargeAmps: d.gridChargeAmpere ?? 0,
        };
      } catch (e) {
        lastError = e;
      }
    }
    throw lastError ?? new Error("Інвертор не відповів на запит налаштувань");
  }

  /**
   * Записує таблицю Time of Use і чекає, поки інвертор виконає команду.
   * Змінює лише час, рівень і заряд від мережі; решту полів бере з шаблону.
   */
  async writeTou(slots: TouSlot[], template: SlotTemplate): Promise<void> {
    const { orderId } = await post<{ orderId: number }>(
      "/order/sys/tou/update",
      {
        deviceSn: this.inverterSn,
        timeUseSettingItems: slots.map((s) => ({
          ...template,
          time: s.time,
          soc: s.soc,
          enableGridCharge: s.gridCharge,
        })),
      },
      this.token,
    );
    for (let attempt = 0; attempt < 15; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      const res = await fetch(`${BASE}/order/${orderId}`, {
        headers: { Authorization: `Bearer ${this.token}` },
        signal: AbortSignal.timeout(15_000),
      });
      const order = (await res.json()) as { status?: number; error?: string | null };
      if (order.status === 666) return;
      if (order.status === 400 || order.status === 500) {
        throw new Error(`інвертор відхилив команду (${order.error ?? `статус ${order.status}`})`);
      }
    }
    throw new Error("інвертор не підтвердив команду за 45 с");
  }

  private async history(granularity: 1 | 2, startAt: string, endAt: string) {
    const { stationDataItems } = await post<{ stationDataItems?: HistoryItem[] }>(
      "/station/history",
      { stationId: this.stationId, granularity, startAt, endAt },
      this.token,
    );
    return stationDataItems ?? [];
  }

  /** 5-хвилинні заміри станції за дні (один запит на день, тому партіями). */
  async samples(dates: string[]): Promise<Sample[]> {
    const out: Sample[] = [];
    for (let i = 0; i < dates.length; i += 5) {
      const days = await Promise.all(dates.slice(i, i + 5).map((d) => this.history(1, d, d)));
      for (const item of days.flat()) {
        const ts = parseTimestamp(item.timeStamp);
        if (ts == null || item.consumptionPower == null) continue;
        out.push({
          ts,
          loadKw: item.consumptionPower / 1000,
          solarKw: (item.generationPower ?? 0) / 1000,
          soc: item.batterySOC ?? null,
        });
      }
    }
    return out.sort((a, b) => a.ts - b.ts);
  }


  /** endDate не включно, максимум 31 день. */
  async dailyEnergy(startDate: string, endDate: string): Promise<DayEnergy[]> {
    const pad = (n = 0) => String(n).padStart(2, "0");
    return (await this.history(2, startDate, endDate)).map((i) => ({
      date: `${i.year}-${pad(i.month)}-${pad(i.day)}`,
      consumptionKwh: i.consumptionValue ?? 0,
      purchaseKwh: i.purchaseValue ?? 0,
      generationKwh: i.generationValue ?? 0,
    }));
  }
}
