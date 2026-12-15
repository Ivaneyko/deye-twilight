import { config } from "./config.ts";
import { HOUR } from "./time.ts";

/** Потужність (кВт) у момент часу. */
export type PowerForecast = (ts: number) => number;

/**
 * Що обіцяє прогноз для твоїх панелей (кВт), без жодних поправок:
 * поправку дає калібрування за фактичною генерацією (calibration.ts).
 */
async function irradiance(base: string, range: Record<string, string>): Promise<PowerForecast> {
  const { peakKw, tilt, azimuth } = config.solar;
  const query = new URLSearchParams({
    latitude: String(config.latitude),
    longitude: String(config.longitude),
    hourly: "global_tilted_irradiance",
    tilt: String(tilt),
    azimuth: String(azimuth),
    timezone: "Europe/Kyiv",
    timeformat: "unixtime",
    ...range,
  });
  const res = await fetch(`${base}?${query}`, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`Open-Meteo: HTTP ${res.status}`);
  const { hourly } = (await res.json()) as {
    hourly: { time: number[]; global_tilted_irradiance: (number | null)[] };
  };
  // Open-Meteo дає середнє за ПОПЕРЕДНЮ годину, тому ключ зсуваємо на її початок.
  const byHour = new Map(
    hourly.time.map((t, i) => [t * 1000 - HOUR, hourly.global_tilted_irradiance[i] ?? 0]),
  );
  return (ts) => ((byHour.get(Math.floor(ts / HOUR) * HOUR) ?? 0) / 1000) * peakKw;
}

export const fetchSolarForecast = () =>
  irradiance("https://api.open-meteo.com/v1/forecast", { forecast_days: "3", past_days: "1" });

/** Прогнози, зроблені заздалегідь на минулі дні, — щоб чесно звірити з фактом. */
export const fetchPastSolarForecasts = (startDate: string, endDate: string) =>
  irradiance("https://historical-forecast-api.open-meteo.com/v1/forecast", {
    start_date: startDate,
    end_date: endDate,
  });
