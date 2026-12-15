function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${name} має бути числом, а не "${raw}"`);
  return value;
}

export const config = {
  outageGroup: process.env.OUTAGE_GROUP || "2.2",
  latitude: num("LATITUDE", 49.53),
  longitude: num("LONGITUDE", 22.85),

  battery: {
    capacityKwh: num("BATTERY_KWH", 16),
    /** Скільки інвертор бере з мережі на заряд. Виміряно: 1,87 кВт (у батарею йде 1,75). */
    chargeKw: num("CHARGE_KW", 1.87),
    /** Запасне значення: у звичайному режимі беремо battLow з інвертора. */
    minSoc: num("MIN_SOC", 25),
    /**
     * Необов'язковий постійний запас понад мінімум, поки світло є.
     * За замовчуванням його немає: план заряджає рівно під відключення.
     */
    emergencySoc: process.env.EMERGENCY_SOC ? num("EMERGENCY_SOC", 0) : null,
    // Відкалібровано за історією 15.11–14.12.2026.
    chargeEfficiency: 0.855,
    dischargeEfficiency: 0.97,
  },

  /** Власне споживання інвертора, якого немає у показнику споживання дому. */
  idleKw: 0.025,

  solar: {
    peakKw: num("PANELS_KW", 5.04),
    /** 0 = горизонтально, 90 = вертикально */
    tilt: num("PANEL_TILT", 35),
    /** 0 = південь, -90 = схід, 90 = захід */
    azimuth: num("PANEL_AZIMUTH", 0),
    performance: 0.8,
    /** Яку частину прогнозу сонця враховуємо в плані: хмари та сніг часто його псують. */
    trust: 0.6,
  },

  /**
   * Запис таблиці в інвертор. Увімкнено; DRY_RUN=1 повертає пробний режим.
   * Швидко вимкнути з телефону — /stop у боті.
   */
  live: process.env.DRY_RUN !== "1",
  /** Не частіше, ніж раз на стільки, крім випадків, коли рівень нижчий за потрібний. */
  minWriteGapMs: 3600_000,

  /** Запас до прогнозу споживання. */
  loadMargin: 1.15,
  tariffUah: num("TARIFF_UAH", 4.32),
};

export type BatteryConfig = typeof config.battery;
