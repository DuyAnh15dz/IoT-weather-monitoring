// Local MQTT simulator for the approved single-device topic layout.
// Run locally: npm run simulate (reads the same server/.env as server.js).
const fs = require('fs');
const path = require('path');
const envFile = fs.existsSync(path.join(__dirname, '.env'))
  ? path.join(__dirname, '.env')
  : path.join(__dirname, '.env.example');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (match && process.env[match[1]] === undefined) process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
  }
}
const mqtt = require('mqtt');
const MQTT_URL = process.env.MQTT_URL || 'mqtt://127.0.0.1:1883';
const DEVICE_ID = process.env.DEVICE_ID || 'ESP32_01';
const INTERVAL_MS = Number(process.env.SIM_INTERVAL_MS) || 5000;
const client = mqtt.connect(MQTT_URL, {
  clientId: `sim-${DEVICE_ID}`,
  username: process.env.MQTT_SIMULATOR_USERNAME || undefined,
  password: process.env.MQTT_SIMULATOR_PASSWORD || undefined,
  will: { topic: 'device/status', payload: JSON.stringify({ device_id: DEVICE_ID, state: 'offline' }), qos: 1, retain: true },
});
let temperature = 28, humidity = 65;
const walk = (v, step, min, max) => Math.max(min, Math.min(max, v + (Math.random() - .5) * step));
function publish(sensor, value) {
  const payload = { device_id: DEVICE_ID, value: Number(value.toFixed(2)), timestamp: new Date().toISOString() };
  client.publish(`sensor/${sensor}`, JSON.stringify(payload), { qos: 1 });
}
client.on('connect', () => {
  console.log(`[sim] connected ${MQTT_URL}; device=${DEVICE_ID}`);
  client.publish('device/status', JSON.stringify({ device_id: DEVICE_ID, state: 'online' }), { qos: 1, retain: true });
  client.subscribe('device/control', { qos: 1 });
  setInterval(() => {
    temperature = walk(temperature, .8, 18, 42);
    humidity = walk(humidity, 2, 30, 95);
    publish('temperature', temperature);
    publish('humidity', humidity);
  }, INTERVAL_MS);
});
client.on('message', (_topic, payload) => {
  try { console.log('[sim] control command:', JSON.parse(payload.toString())); }
  catch { console.warn('[sim] invalid command'); }
});
process.on('SIGINT', () => {
  client.publish('device/status', JSON.stringify({ device_id: DEVICE_ID, state: 'offline' }), { qos: 1 }, () => {
    client.end(true, () => process.exit(0));
  });
});

