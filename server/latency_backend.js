// Standalone MQTT latency collector.
// Run from server/ with: node latency_backend.js
// Set MQTT_URL, MQTT_USERNAME, MQTT_PASSWORD, and optionally LATENCY_CSV_PATH.
const fs = require('fs');
const path = require('path');
const mqtt = require('mqtt');

const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (match && process.env[match[1]] === undefined) {
      process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
    }
  }
}

const MQTT_URL = process.env.MQTT_URL || 'mqtt://127.0.0.1:1884';
const MQTT_USERNAME = process.env.MQTT_USERNAME || undefined;
const MQTT_PASSWORD = process.env.MQTT_PASSWORD || undefined;
const DEVICE_ID_FILTER = process.env.DEVICE_ID || '';
const CSV_PATH = path.resolve(
  process.env.LATENCY_CSV_PATH || path.join(__dirname, 'latency_measurements.csv'),
);

const SENSOR_BY_TOPIC = {
  'sensor/temperature': 'temperature',
  'sensor/humidity': 'humidity',
};
const CSV_COLUMNS = [
  'device_id',
  'sensor',
  'message_id',
  'sampled_at_utc',
  'backend_received_at_utc',
  'sensor_to_backend_ms',
  'valid_for_histogram',
];

function csvEscape(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return `"${text.replace(/"/g, '""')}"`;
}

function rejectMessage(reason, topic) {
  console.warn(JSON.stringify({
    type: 'latency_sample_rejected',
    topic,
    reason,
  }));
}

fs.mkdirSync(path.dirname(CSV_PATH), { recursive: true });
const csvAlreadyHasHeader = fs.existsSync(CSV_PATH) && fs.statSync(CSV_PATH).size > 0;
const csvStream = fs.createWriteStream(CSV_PATH, { flags: 'a' });
csvStream.on('error', error => {
  console.error('[csv] write failed:', error.message);
});
if (!csvAlreadyHasHeader) {
  csvStream.write(`\uFEFF${CSV_COLUMNS.map(csvEscape).join(',')}\r\n`);
}

const client = mqtt.connect(MQTT_URL, {
  clientId: `latency-backend-${process.pid}`,
  username: MQTT_USERNAME,
  password: MQTT_PASSWORD,
  reconnectPeriod: 2000,
  connectTimeout: 10000,
});

client.on('connect', () => {
  client.subscribe(Object.keys(SENSOR_BY_TOPIC), { qos: 1 }, error => {
    if (error) {
      console.error('[mqtt] subscribe failed:', error.message);
      return;
    }
    console.log(`[mqtt] subscribed; broker=${MQTT_URL}; csv=${CSV_PATH}`);
  });
});

client.on('message', (topic, payload) => {
  const backendReceivedAtMs = Date.now();
  const backendReceivedAtUtc = new Date(backendReceivedAtMs).toISOString();
  const sensor = SENSOR_BY_TOPIC[topic];
  if (!sensor) return;

  let reading;
  try {
    reading = JSON.parse(payload.toString());
  } catch (error) {
    rejectMessage(`invalid JSON: ${error.message}`, topic);
    return;
  }

  if (!reading || typeof reading !== 'object' || Array.isArray(reading)) {
    rejectMessage('payload must be a JSON object', topic);
    return;
  }

  const deviceId = reading.device_id;
  if (typeof deviceId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(deviceId)) {
    rejectMessage('invalid device_id', topic);
    return;
  }
  if (DEVICE_ID_FILTER && deviceId !== DEVICE_ID_FILTER) return;
  if (typeof reading.message_id !== 'string' || reading.message_id.length === 0) {
    rejectMessage('missing message_id', topic);
    return;
  }
  if (typeof reading.value !== 'number' || !Number.isFinite(reading.value)) {
    rejectMessage('value must be a finite number', topic);
    return;
  }

  const sampledAtMs = Date.parse(reading.sampled_at_utc || '');
  if (!Number.isFinite(sampledAtMs)) {
    rejectMessage('missing or invalid sampled_at_utc', topic);
    return;
  }

  const sensorToBackendMs = backendReceivedAtMs - sampledAtMs;
  const validForHistogram = sensorToBackendMs >= 0;
  const record = {
    type: 'sensor_to_backend_latency',
    device_id: deviceId,
    sensor,
    message_id: reading.message_id,
    value: reading.value,
    sampled_at_utc: new Date(sampledAtMs).toISOString(),
    backend_received_at_utc: backendReceivedAtUtc,
    sensor_to_backend_ms: sensorToBackendMs,
    valid_for_histogram: validForHistogram,
  };

  console.log(JSON.stringify(record));
  const csvLine = [
    deviceId,
    sensor,
    reading.message_id,
    record.sampled_at_utc,
    backendReceivedAtUtc,
    sensorToBackendMs,
    validForHistogram,
  ].map(csvEscape).join(',');
  if (!csvStream.write(`${csvLine}\r\n`)) {
    console.warn('[csv] write buffer is full; data is queued by the stream');
  }
});

client.on('reconnect', () => console.warn('[mqtt] reconnecting'));
client.on('error', error => console.error('[mqtt] error:', error.message));

process.on('SIGINT', () => {
  console.log('\n[shutdown] closing MQTT and CSV output');
  client.end(false);
  csvStream.end();
});
