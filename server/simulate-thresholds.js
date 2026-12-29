// Publishes synthetic readings that exercise the backend's configured threshold rules.
// Run from this directory: node simulate-thresholds.js <hot|cold|humidity|wind|all> [--actuate]
// Safe mode uses SIM_THRESHOLD_* IDs. --actuate uses DEVICE_ID so real hardware receives backend alerts.
// It never publishes device/status or control messages directly.
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const mqtt = require('mqtt');

const configPath = path.join(__dirname, '.env');
const fallbackConfigPath = path.join(__dirname, '.env.example');
const configFile = fs.existsSync(configPath) ? configPath : fallbackConfigPath;
const fileValues = {};
if (fs.existsSync(configFile)) {
  for (const line of fs.readFileSync(configFile, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (match) fileValues[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
  }
}
function setting(name, fallback = '') {
  return process.env[name] !== undefined ? process.env[name] : (fileValues[name] ?? fallback);
}
function numberSetting(name, fallback) {
  const raw = setting(name, '');
  if (raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

const MQTT_URL = setting('MQTT_URL', 'mqtt://127.0.0.1:1883');
const DEVICE_ID_PREFIX = 'SIM_THRESHOLD_';
const SAMPLE_INTERVAL_MS = Math.max(250, numberSetting('SIM_SCENARIO_INTERVAL_MS', 2000));
const REQUIRED_DURATION_MS = Math.max(0, numberSetting('ALERT_REQUIRED_DURATION_MS', 0));
const SCENARIOS = {
  hot: {
    label: 'Nhiệt độ cao', sensor: 'temperature', thresholdName: 'ALERT_TEMPERATURE_HIGH_C',
    fallback: 40, direction: 'above', minimum: -50, maximum: 100, unit: 'C', suffix: 'HOT',
  },
  cold: {
    label: 'Nhiệt độ thấp', sensor: 'temperature', thresholdName: 'ALERT_TEMPERATURE_LOW_C',
    fallback: 15, direction: 'below', minimum: -50, maximum: 100, unit: 'C', suffix: 'COLD',
  },
  humidity: {
    label: 'Độ ẩm cao', sensor: 'humidity', thresholdName: 'ALERT_HUMIDITY_PERCENT',
    fallback: 85, direction: 'above', minimum: 0, maximum: 100, unit: '%', suffix: 'HUMIDITY',
  },
  wind: {
    label: 'Gió vượt ngưỡng', sensor: 'wind_speed', thresholdName: 'ALERT_WIND_SPEED_MPS',
    fallback: 10.8, direction: 'above', minimum: 0, maximum: 150, unit: 'm/s', suffix: 'WIND',
  },
};

function usage() {
  console.log('Trình mô phỏng ngưỡng cảnh báo MQTT');
  console.log('Cách dùng: node simulate-thresholds.js <hot|cold|humidity|wind|all> [--actuate]');
  console.log('Ví dụ:    node simulate-thresholds.js hot');
  console.log('Kích hoạt phần cứng thật: node simulate-thresholds.js hot --actuate');
  console.log('Đọc ngưỡng từ server/.env; nếu không có thì dùng server/.env.example.');
  console.log('Mặc định dùng ID SIM_THRESHOLD_*; --actuate dùng DEVICE_ID và ghi mẫu thử vào lịch sử thiết bị đó.');
}
function round2(value) { return Math.round(value * 100) / 100; }
function valuesFor(scenario, threshold) {
  const margin = Math.max(0.5, Math.abs(threshold) * 0.05);
  const breach = scenario.direction === 'above' ? threshold + margin : threshold - margin;
  const safe = scenario.direction === 'above' ? threshold - margin : threshold + margin;
  if (breach < scenario.minimum || breach > scenario.maximum || safe < scenario.minimum || safe > scenario.maximum) {
    throw new Error(`Không thể mô phỏng cả giá trị vượt và giá trị an toàn quanh ngưỡng ${threshold}${scenario.unit} trong dải backend chấp nhận (${scenario.minimum}..${scenario.maximum}).`);
  }
  return { safe: round2(safe), breach: round2(breach) };
}
function wait(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }
function publishReading(client, scenario, deviceId, value, counter) {
  const payload = JSON.stringify({
    device_id: deviceId,
    value,
    unit: scenario.unit,
    timestamp: new Date().toISOString(),
    message_id: `threshold-${deviceId}-${counter}`,
  });
  return new Promise((resolve, reject) => {
    client.publish(`sensor/${scenario.sensor}`, payload, { qos: 1, retain: false }, error => {
      if (error) reject(error);
      else resolve();
    });
  });
}

async function runScenario(client, name, counterRef, actuate, targetDeviceId) {
  const scenario = SCENARIOS[name];
  const threshold = numberSetting(scenario.thresholdName, scenario.fallback);
  if (threshold === null) {
    console.log(`[skip] ${scenario.label}: ${scenario.thresholdName} đang để trống; luật gió chưa bật.`);
    return;
  }
  if (threshold < scenario.minimum || threshold > scenario.maximum) {
    throw new Error(`${scenario.thresholdName}=${threshold} nằm ngoài dải dữ liệu backend chấp nhận.`);
  }
  const { safe, breach } = valuesFor(scenario, threshold);
  const deviceId = actuate ? targetDeviceId : `${DEVICE_ID_PREFIX}${scenario.suffix}`;
  const samples = Math.max(2, Math.ceil(REQUIRED_DURATION_MS / SAMPLE_INTERVAL_MS) + 1);

  console.log(`\n[${name}] ${scenario.label} | thiết bị mô phỏng: ${deviceId}`);
  if (actuate) console.log('[warning] Chế độ phần cứng thật: dữ liệu thử sẽ lẫn trong lịch sử của thiết bị này.');
  console.log(`Ngưỡng: ${threshold}${scenario.unit}; giá trị vượt: ${breach}${scenario.unit}; thời lượng cảnh báo: ${REQUIRED_DURATION_MS} ms.`);
  await publishReading(client, scenario, deviceId, safe, ++counterRef.value);
  await wait(SAMPLE_INTERVAL_MS);
  for (let index = 0; index < samples; index += 1) {
    await publishReading(client, scenario, deviceId, breach, ++counterRef.value);
    if (index < samples - 1) await wait(SAMPLE_INTERVAL_MS);
  }
  await wait(SAMPLE_INTERVAL_MS);
  await publishReading(client, scenario, deviceId, safe, ++counterRef.value);
  console.log(`[done] Đã gửi ${samples} mẫu vượt ngưỡng và một mẫu trở về an toàn.`);
  console.log('[info] Cảnh báo của backend được chốt đến khi xác nhận trên dashboard.');
}

async function main() {
  const args = process.argv.slice(2);
  const requested = args.find(arg => !arg.startsWith('--'));
  const actuate = args.includes('--actuate');
  if (args.includes('--help') || args.includes('-h')) {
    usage();
    return;
  }
  if (!requested) {
    usage();
    process.exitCode = 2;
    return;
  }
  if (requested !== 'all' && !Object.hasOwn(SCENARIOS, requested)) {
    usage();
    throw new Error(`Kịch bản không hợp lệ: ${requested}`);
  }
  const scenarios = requested === 'all' ? Object.keys(SCENARIOS) : [requested];
  const targetDeviceId = setting('DEVICE_ID', 'ESP32_01');
  if (actuate && !/^[A-Za-z0-9_-]{1,64}$/.test(targetDeviceId)) {
    throw new Error(`DEVICE_ID không hợp lệ để gửi lệnh tới phần cứng: ${targetDeviceId}`);
  }
  if (actuate) {
    console.log(`[warning] Sẽ dùng DEVICE_ID=${targetDeviceId}; ESP32 có thể bật LED và còi khi backend phát hiện vượt ngưỡng.`);
  }
  if (requested === 'wind' && numberSetting(SCENARIOS.wind.thresholdName, null) === null) {
    throw new Error('Luật gió đang tắt vì ALERT_WIND_SPEED_MPS để trống trong server/.env. Mô phỏng không tự sửa cấu hình.');
  }

  const client = mqtt.connect(MQTT_URL, {
    clientId: `threshold-sim-${crypto.randomBytes(4).toString('hex')}`,
    username: setting('MQTT_SIMULATOR_USERNAME') || undefined,
    password: setting('MQTT_SIMULATOR_PASSWORD') || undefined,
    connectTimeout: 10_000,
    reconnectPeriod: 1000,
  });
  let started = false;
  let timeout;
  client.on('error', error => console.error(`[mqtt] ${error.message}`));
  const connectTimeout = new Promise((_, reject) => {
    timeout = setTimeout(() => reject(new Error(`Không kết nối được tới MQTT broker ${MQTT_URL}.`)), 15_000);
  });
  const connected = new Promise(resolve => client.once('connect', resolve));
  try {
    await Promise.race([connected, connectTimeout]);
    clearTimeout(timeout);
    started = true;
    console.log(`[mqtt] Đã kết nối ${MQTT_URL}; đọc cấu hình từ ${path.basename(configFile)}.`);
    const counterRef = { value: 0 };
    for (const name of scenarios) await runScenario(client, name, counterRef, actuate, targetDeviceId);
  } finally {
    clearTimeout(timeout);
    if (client.connected) await new Promise(resolve => client.end(false, {}, resolve));
    else client.end(true);
    if (started) console.log('[mqtt] Đã ngắt kết nối.');
  }
}

main().catch(error => {
  console.error(`[error] ${error.message}`);
  process.exitCode = 1;
});

