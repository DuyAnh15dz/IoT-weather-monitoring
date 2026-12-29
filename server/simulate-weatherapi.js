// Optional live API smoke check; uses server/.env and never prints the key.
const fs = require('fs');
const path = require('path');
const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (match && process.env[match[1]] === undefined) process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
  }
}
const { fetchCurrent } = require('./weatherapi');

async function main() {
  const retries = Number(process.env.WEATHER_API_RETRIES);
  const reading = await fetchCurrent({
    apiKey: process.env.WEATHER_API_KEY,
    location: process.env.WEATHER_LOCATION,
    timeoutMs: Number(process.env.WEATHER_API_TIMEOUT_MS) || 8000,
    retries: Number.isFinite(retries) ? retries : 2,
    maxAgeMs: Number(process.env.WEATHER_MAX_AGE_MS) || 1_800_000,
  });
  console.log(JSON.stringify({ ...reading, recordedAt: reading.recordedAt.toISOString(), receivedAt: reading.receivedAt.toISOString() }, null, 2));
}

main().catch(error => {
  console.error(`WeatherAPI check failed: ${error.message}`);
  process.exitCode = 1;
});
