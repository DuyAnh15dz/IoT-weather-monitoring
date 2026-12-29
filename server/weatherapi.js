'use strict';

const KPH_TO_MPS = 1 / 3.6;

function validateLocation(location) {
  if (typeof location !== 'string' || !location.trim() || location.length > 200) return false;
  const value = location.trim();
  if (/^-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?$/.test(value)) {
    const [lat, lon] = value.split(',').map(Number);
    return lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
  }
  return /^[\p{L}\p{N} .,'()_-]+$/u.test(value);
}

function parseCurrent(data, now = Date.now(), maxAgeMs = 30 * 60_000) {
  const current = data && data.current;
  const location = data && data.location;
  if (!current || !location || !Number.isFinite(current.last_updated_epoch) ||
      !Number.isFinite(current.wind_kph) || !Number.isFinite(current.wind_degree) ||
      typeof current.wind_dir !== 'string' || !Number.isFinite(current.gust_kph) || !Number.isFinite(current.cloud)) {
    throw new Error('WeatherAPI response is missing valid current weather fields');
  }
  const recordedAt = new Date(current.last_updated_epoch * 1000);
  const ageMs = now - recordedAt.getTime();
  if (ageMs < -5 * 60_000 || ageMs > maxAgeMs) throw new Error('WeatherAPI response is stale');
  if (current.wind_kph < 0 || current.gust_kph < 0 || current.wind_degree < 0 || current.wind_degree > 360 ||
      current.wind_dir.length > 8 || current.cloud < 0 || current.cloud > 100) throw new Error('WeatherAPI response contains out-of-range weather data');
  return {
    provider: 'weatherapi.com',
    location: [location.name, location.region, location.country].filter(Boolean).join(', '),
    windSpeedMps: current.wind_kph * KPH_TO_MPS,
    windDegree: Math.round(current.wind_degree),
    windDir: current.wind_dir,
    gustMps: current.gust_kph * KPH_TO_MPS,
    cloudCoverPercent: current.cloud,
    recordedAt,
    receivedAt: new Date(now),
  };
}

async function fetchCurrent({ apiKey, location, timeoutMs = 8000, retries = 2, maxAgeMs, fetchImpl = fetch }) {
  if (typeof apiKey !== 'string' || !apiKey.trim()) throw new Error('WEATHER_API_KEY is not configured');
  if (!validateLocation(location)) throw new Error('WEATHER_LOCATION is invalid');
  const url = new URL('https://api.weatherapi.com/v1/current.json');
  url.searchParams.set('key', apiKey);
  url.searchParams.set('q', location.trim());
  url.searchParams.set('aqi', 'no');
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, { signal: controller.signal });
      if (!response.ok) {
        const retryable = response.status === 429 || response.status >= 500;
        if (!retryable || attempt === retries) throw new Error(`WeatherAPI request failed with HTTP ${response.status}`);
        lastError = new Error(`WeatherAPI request failed with HTTP ${response.status}`);
      } else {
        return parseCurrent(await response.json(), Date.now(), maxAgeMs);
      }
    } catch (error) {
      lastError = error.name === 'AbortError' ? new Error('WeatherAPI request timed out') : error;
      if (attempt === retries || (error.name !== 'AbortError' && !/^fetch failed$/i.test(error.message))) throw lastError;
    } finally {
      clearTimeout(timeout);
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(500 * (2 ** attempt), 4000)));
  }
  throw lastError || new Error('WeatherAPI request failed');
}

module.exports = { fetchCurrent, parseCurrent, validateLocation, KPH_TO_MPS };
