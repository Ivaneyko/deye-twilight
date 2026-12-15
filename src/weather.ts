import { config } from "./config.ts";
import { HOUR } from "./time.ts";

/** Повертає очікувану генерацію панелей (кВт) у момент часу. */
export type PowerForecast = (ts: number) => number;

export async function fetchSolarForecast(): Promise<PowerForecast> {
  const { peakKw, tilt, azimuth, performance } = config.solar;
  const query = new URLSearchParams({
    latitude: String(config.latitude),
    longitude: String(config.longitude),
    hourly: "global_tilted_irradiance",
    tilt: String(tilt),
    azimuth: String(azimuth),
    timezone: "Europe/Kyiv",
    timeformat: "unixtime",
    forecast_days: "3",
  });
  const res = await fetch(`https://api.open-meteo.com/v1/forecast?${query}`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Open-Meteo: HTTP ${res.status}`);
  const { hourly } = (await res.json()) as {
    hourly: { time: number[]; global_tilted_irradiance: (number | null)[] };
  };

  // Open-Meteo дає середнє за ПОПЕРЕДНЮ годину, тому ключ зсуваємо на її початок.
  const byHour = new Map(
    hourly.time.map((t, i) => [t * 1000 - HOUR, hourly.global_tilted_irradiance[i] ?? 0]),
  );
  return (ts) => ((byHour.get(Math.floor(ts / HOUR) * HOUR) ?? 0) / 1000) * peakKw * performance;
}
