import type { DatabaseSync } from 'node:sqlite';
import { HttpError } from './contracts.ts';

type Settings = { label: string; latitude: number; longitude: number; timezone: string };
type Weather = {
  temperature: number | null; humidity: number | null; minimum: number | null; maximum: number | null;
  date: string | null; sunset: string | null; receivedAt: number;
};
type Metric = {
  key: string; type: 'number' | 'text'; unit: '°C' | '%' | 'text'; value: number | string | null;
  quality: 'fresh' | 'unavailable'; reason?: 'unavailable'; receivedAt: string; ttlMs: number;
  origin: { provider: 'nexapanel' | 'open-meteo'; scope: 'external' };
};
export type ClockMetrics = { sourceId: 'clock'; values: Metric[] };

const refreshMs = 15 * 60000;
const retryMs = 60000;
const maxWeatherAgeMs = 30 * 60000;

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function within(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && min <= value && value <= max;
}

function timezoneFormatter(value: unknown) {
  if (typeof value !== 'string' || value.length > 64 ||
      !/^(?:UTC|[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)+)$/.test(value)) return null;
  try { return new Intl.DateTimeFormat('en-US', { timeZone: value, timeZoneName: 'longOffset' }); }
  catch { return null; }
}

function offsetMinutes(formatter: Intl.DateTimeFormat) {
  const zone = formatter.formatToParts().find(part => part.type === 'timeZoneName')?.value;
  const match = /^GMT([+-])(\d{2}):(\d{2})/.exec(zone ?? '');
  return match ? (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3])) : 0;
}

async function getJson(url: URL, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(6000);
  const response = await fetch(url, { redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!response.ok) throw new Error('Open-Meteo HTTP ' + response.status);
  return object(await response.json());
}

export async function searchClockLocations(name: string) {
  const term = name.trim();
  if (term.length < 2 || term.length > 100)
    throw new HttpError(400, 'invalid_input', 'Informe de 2 a 100 caracteres para buscar a cidade.');
  const url = new URL('https://geocoding-api.open-meteo.com/v1/search');
  url.search = new URLSearchParams({ name: term, language: 'pt', count: '8' }).toString();
  try {
    const { results } = await getJson(url);
    return (Array.isArray(results) ? results : []).flatMap(result => {
      const { name, admin1, country, latitude, longitude, timezone } = object(result);
      if (typeof name !== 'string' || !within(latitude, -90, 90) || !within(longitude, -180, 180) ||
          !timezoneFormatter(timezone)) return [];
      return [{ name, region: typeof admin1 === 'string' ? admin1 : '', country: typeof country === 'string' ? country : '',
        latitude, longitude, timezone }];
    });
  } catch {
    throw new HttpError(503, 'unavailable', 'Busca de cidades indisponível. Você pode informar as coordenadas.');
  }
}

function first(value: unknown): unknown {
  return Array.isArray(value) ? value[0] : undefined;
}

async function readWeather(settings: Settings, signal: AbortSignal): Promise<Weather> {
  const url = new URL('https://api.open-meteo.com/v1/forecast');
  url.search = new URLSearchParams({
    latitude: String(settings.latitude), longitude: String(settings.longitude), timezone: settings.timezone,
    current: 'temperature_2m,relative_humidity_2m', daily: 'temperature_2m_min,temperature_2m_max,sunset',
    forecast_days: '1',
  }).toString();
  const result = await getJson(url, signal);
  const current = object(result.current);
  const daily = object(result.daily);
  const minimum = first(daily.temperature_2m_min);
  const maximum = first(daily.temperature_2m_max);
  const day = first(daily.time);
  const sunset = first(daily.sunset);
  const date = typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null;
  const time = typeof sunset === 'string' ? /^(\d{4}-\d{2}-\d{2})T((?:[01]\d|2[0-3]):[0-5]\d)$/.exec(sunset) : null;
  return {
    temperature: within(current.temperature_2m, -100, 100) ? current.temperature_2m : null,
    humidity: within(current.relative_humidity_2m, 0, 100) ? current.relative_humidity_2m : null,
    minimum: within(minimum, -100, 100) ? minimum : null,
    maximum: within(maximum, -100, 100) ? maximum : null,
    date, sunset: time && time[1] === date ? time[2] : null, receivedAt: Date.now(),
  };
}

export function createClock(db: DatabaseSync) {
  let settings = (db.prepare('SELECT label, latitude, longitude, timezone FROM clock_settings WHERE id=1').get() as
    Settings | undefined) ?? null;
  let formatter = timezoneFormatter(settings?.timezone);
  let weather: Weather | null = null;
  let pending: AbortController | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let publish = () => {};
  let nextRefresh = 0;
  let lastOffset: number | undefined;

  async function refresh() {
    if (!settings || pending) return;
    const request = new AbortController();
    pending = request;
    try {
      const result = await readWeather(settings, request.signal);
      if (request.signal.aborted) return;
      weather = result;
      nextRefresh = Date.now() + refreshMs;
      publish();
    } catch {
      if (!request.signal.aborted) nextRefresh = Date.now() + retryMs;
    } finally {
      if (pending === request) pending = undefined;
    }
  }

  function tick() {
    if (!formatter) return;
    const offset = offsetMinutes(formatter);
    if (offset !== lastOffset) {
      lastOffset = offset;
      publish();
    }
    if (Date.now() >= nextRefresh) void refresh();
  }

  function save(input: unknown) {
    const { label, latitude, longitude, timezone } = object(input);
    const name = typeof label === 'string' ? label.trim().normalize() : '';
    if (!name || Buffer.byteLength(name) > 48 || /[\x00-\x1F\x7F]/.test(name))
      throw new HttpError(400, 'invalid_input', 'O nome no painel deve ocupar de 1 a 48 bytes em UTF-8.', 'label');
    if (!within(latitude, -90, 90) || !within(longitude, -180, 180))
      throw new HttpError(400, 'invalid_input', 'Informe latitude e longitude válidas.');
    const nextFormatter = timezoneFormatter(timezone);
    if (typeof timezone !== 'string' || !nextFormatter)
      throw new HttpError(400, 'invalid_input', 'Informe um fuso horário IANA válido.', 'timezone');
    const changedForecast = !settings || latitude !== settings.latitude ||
      longitude !== settings.longitude || timezone !== settings.timezone;
    db.prepare('INSERT INTO clock_settings VALUES (1,?,?,?,?) ON CONFLICT(id) DO UPDATE SET ' +
      'label=excluded.label,latitude=excluded.latitude,longitude=excluded.longitude,timezone=excluded.timezone')
      .run(name, latitude, longitude, timezone);
    settings = { label: name, latitude, longitude, timezone };
    formatter = nextFormatter;
    lastOffset = offsetMinutes(formatter);
    if (changedForecast) {
      pending?.abort();
      pending = undefined;
      weather = null;
      nextRefresh = 0;
    }
    publish();
    if (changedForecast) void refresh();
    return settings;
  }

  function metrics(): ClockMetrics | null {
    if (!settings || !formatter) return null;
    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const values: Metric[] = [
      { key: 'clock.location', type: 'text', unit: 'text', value: settings.label, quality: 'fresh',
        receivedAt: nowIso, ttlMs: 3600000, origin: { provider: 'nexapanel', scope: 'external' } },
      { key: 'clock.utc_offset', type: 'text', unit: 'text', value: String(offsetMinutes(formatter)), quality: 'fresh',
        receivedAt: nowIso, ttlMs: 3600000, origin: { provider: 'nexapanel', scope: 'external' } },
    ];
    const expiresIn = weather ? maxWeatherAgeMs - (now - weather.receivedAt) : 0;
    const fresh = expiresIn >= 1000 ? weather : null;
    const receivedAt = fresh ? new Date(fresh.receivedAt).toISOString() : nowIso;
    const ttlMs = fresh ? expiresIn : retryMs;
    const add = (key: string, unit: Metric['unit'], value: number | string | null) => {
      values.push({ key: 'weather.' + key, type: unit === 'text' ? 'text' : 'number', unit, value,
        quality: value === null ? 'unavailable' : 'fresh', reason: value === null ? 'unavailable' : undefined,
        receivedAt, ttlMs, origin: { provider: 'open-meteo', scope: 'external' } });
    };
    add('temperature', '°C', fresh?.temperature ?? null);
    add('humidity', '%', fresh?.humidity ?? null);
    add('minimum', '°C', fresh?.minimum ?? null);
    add('maximum', '°C', fresh?.maximum ?? null);
    add('sunset', 'text', fresh?.sunset ?? null);
    add('date', 'text', fresh?.date ?? null);
    return { sourceId: 'clock', values };
  }

  return {
    settings: () => settings, save, metrics,
    start(send: () => void) {
      publish = send;
      tick();
      timer = setInterval(tick, retryMs);
      timer.unref();
    },
    close() {
      clearInterval(timer);
      pending?.abort();
    },
  };
}

export type Clock = ReturnType<typeof createClock>;
