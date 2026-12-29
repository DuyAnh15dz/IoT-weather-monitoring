// Standalone application-level MQTT packet-loss collector.
// Run in Docker with: docker compose --profile measurement run --build --rm packet-loss-collector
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
const DEVICE_ID = process.env.PACKET_LOSS_DEVICE_ID || 'ESP32_PACKET_LOSS_DEMO';
const OUTPUT_DIR = path.resolve(
  process.env.PACKET_LOSS_OUTPUT_DIR || path.join(__dirname, 'packet_loss_data'),
);

const EXPECTED_PACKETS_PER_SENSOR = 31;
const TEST_DURATION_MS = 300000;
const COLLECTION_GRACE_MS = 30000;
const FIRST_PACKET_TIMEOUT_MS = 900000;

const SENSOR_BY_TOPIC = {
  'sensor/temperature': 'temperature',
  'sensor/humidity': 'humidity',
};
const CSV_COLUMNS = [
  'device_id',
  'run_id',
  'sensor',
  'sensor_sequence',
  'expected_packets_per_sensor',
  'message_id',
  'value',
  'sampled_uptime_ms',
  'backend_received_at_utc',
  'is_duplicate',
];

function csvEscape(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return `"${text.replace(/"/g, '""')}"`;
}

function rejectMessage(reason, topic) {
  console.warn(JSON.stringify({
    type: 'packet_loss_sample_rejected',
    topic,
    reason,
  }));
}

function missingSequences(received) {
  const missing = [];
  for (let sequence = 1; sequence <= EXPECTED_PACKETS_PER_SENSOR; sequence += 1) {
    if (!received.has(sequence)) missing.push(sequence);
  }
  return missing;
}

fs.mkdirSync(OUTPUT_DIR, { recursive: true });

const receivedBySensor = {
  temperature: new Set(),
  humidity: new Set(),
};
let runId = null;
let csvPath = null;
let reportPath = null;
let csvStream = null;
let firstReceivedAtMs = null;
let lastReceivedAtMs = null;
let duplicateCount = 0;
let rejectedCount = 0;
let conflictingRunIdCount = 0;
let packetsBeforeFirstSequence = 0;
let finalized = false;
let collectionTimer = null;
let firstPacketTimer = null;
let exitCode = 0;
const sourceUptimes = [];

const client = mqtt.connect(MQTT_URL, {
  clientId: `packet-loss-backend-${process.pid}`,
  username: MQTT_USERNAME,
  password: MQTT_PASSWORD,
  reconnectPeriod: 2000,
  connectTimeout: 10000,
});

function openRunFiles(activeRunId) {
  const safeRunId = activeRunId.replace(/[^A-Za-z0-9_-]/g, '_');
  const prefix = `${DEVICE_ID}_${safeRunId}`;
  csvPath = path.join(OUTPUT_DIR, `${prefix}.csv`);
  reportPath = path.join(OUTPUT_DIR, `${prefix}_report.json`);
  csvStream = fs.createWriteStream(csvPath, { flags: 'wx' });
  csvStream.on('error', error => {
    exitCode = 1;
    console.error('[csv] write failed:', error.message);
  });
  csvStream.write(`\uFEFF${CSV_COLUMNS.map(csvEscape).join(',')}\r\n`);
  console.log(`[csv] writing received packets to ${csvPath}`);
}

function buildReport(reason) {
  const now = Date.now();
  const observationMs = firstReceivedAtMs === null ? 0 : now - firstReceivedAtMs;
  const backendTestSpanMs = firstReceivedAtMs === null || lastReceivedAtMs === null
    ? null
    : lastReceivedAtMs - firstReceivedAtMs;
  const sourceUptimeSpanMs = sourceUptimes.length > 1
    ? Math.max(...sourceUptimes) - Math.min(...sourceUptimes)
    : null;
  const complete = backendTestSpanMs !== null &&
    backendTestSpanMs >= TEST_DURATION_MS &&
    conflictingRunIdCount === 0;
  const missingTemperature = missingSequences(receivedBySensor.temperature);
  const missingHumidity = missingSequences(receivedBySensor.humidity);
  const receivedUnique =
    receivedBySensor.temperature.size + receivedBySensor.humidity.size;
  const expectedTotal = EXPECTED_PACKETS_PER_SENSOR * 2;
  const missingTotal = complete
    ? missingTemperature.length + missingHumidity.length
    : null;

  return {
    type: 'packet_loss_report',
    status: complete ? 'complete' : 'incomplete',
    reason,
    device_id: DEVICE_ID,
    run_id: runId,
    configured_test_duration_ms: TEST_DURATION_MS,
    expected_packets_per_sensor: EXPECTED_PACKETS_PER_SENSOR,
    expected_packets_total: expectedTotal,
    unique_packets_received: {
      temperature: receivedBySensor.temperature.size,
      humidity: receivedBySensor.humidity.size,
      total: receivedUnique,
    },
    missing_packets: complete
      ? {
          temperature: missingTemperature,
          humidity: missingHumidity,
          total: missingTotal,
        }
      : null,
    duplicates_received: duplicateCount,
    rejected_messages: rejectedCount,
    conflicting_run_id_messages: conflictingRunIdCount,
    packets_seen_before_sequence_one: packetsBeforeFirstSequence,
    packet_loss_percent: complete
      ? Number(((missingTotal / expectedTotal) * 100).toFixed(2))
      : null,
    backend_observation_ms: observationMs,
    backend_test_span_ms: backendTestSpanMs,
    observed_source_uptime_span_ms: sourceUptimeSpanMs,
    metric_definition: 'missing scheduled sensor sequence numbers divided by expected packets',
    interpretation: 'Application-level loss includes packets not generated or not delivered; it does not isolate the network layer.',
    first_packet_received_at_utc: firstReceivedAtMs === null
      ? null
      : new Date(firstReceivedAtMs).toISOString(),
    last_packet_received_at_utc: lastReceivedAtMs === null
      ? null
      : new Date(lastReceivedAtMs).toISOString(),
  };
}

function closeCollector() {
  client.end(true);
  if (csvStream) csvStream.end();
}

function finalize(reason) {
  if (finalized) return;
  finalized = true;
  if (collectionTimer) clearTimeout(collectionTimer);
  if (firstPacketTimer) clearTimeout(firstPacketTimer);

  const report = buildReport(reason);
  if (reportPath) {
    try {
      fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      console.log(`[report] saved to ${reportPath}`);
    } catch (error) {
      exitCode = 1;
      console.error('[report] write failed:', error.message);
    }
  }
  console.log(JSON.stringify(report, null, 2));
  closeCollector();
  process.exitCode = exitCode || (report.status === 'complete' ? 0 : 2);
}

function stopWithoutRun(reason) {
  if (finalized) return;
  finalized = true;
  if (firstPacketTimer) clearTimeout(firstPacketTimer);
  console.error(`[packet_loss] ${reason}; no complete measurement report was produced`);
  closeCollector();
  process.exitCode = 1;
}

client.on('connect', () => {
  client.subscribe(Object.keys(SENSOR_BY_TOPIC), { qos: 1 }, error => {
    if (error) {
      console.error('[mqtt] subscribe failed:', error.message);
      return;
    }
    console.log(`[mqtt] subscribed; broker=${MQTT_URL}; expected_device=${DEVICE_ID}`);
  });
});

client.on('message', (topic, payload) => {
  if (finalized) return;
  const sensor = SENSOR_BY_TOPIC[topic];
  if (!sensor) return;

  let packet;
  try {
    packet = JSON.parse(payload.toString());
  } catch (error) {
    rejectedCount += 1;
    rejectMessage(`invalid JSON: ${error.message}`, topic);
    return;
  }

  if (!packet || typeof packet !== 'object' || Array.isArray(packet)) {
    rejectedCount += 1;
    rejectMessage('payload must be a JSON object', topic);
    return;
  }
  if (packet.device_id !== DEVICE_ID) return;
  if (packet.sensor !== sensor) {
    rejectedCount += 1;
    rejectMessage('sensor does not match MQTT topic', topic);
    return;
  }
  if (typeof packet.run_id !== 'string' || !/^[A-Za-z0-9_-]{1,63}$/.test(packet.run_id)) {
    rejectedCount += 1;
    rejectMessage('invalid run_id', topic);
    return;
  }
  if (!Number.isInteger(packet.sensor_sequence) ||
      packet.sensor_sequence < 1 ||
      packet.sensor_sequence > EXPECTED_PACKETS_PER_SENSOR) {
    rejectedCount += 1;
    rejectMessage('sensor_sequence is outside the expected range', topic);
    return;
  }
  if (packet.expected_packets_per_sensor !== EXPECTED_PACKETS_PER_SENSOR) {
    rejectedCount += 1;
    rejectMessage('unexpected expected_packets_per_sensor value', topic);
    return;
  }
  if (packet.test_duration_ms !== TEST_DURATION_MS ||
      !Number.isInteger(packet.sampled_uptime_ms) ||
      typeof packet.message_id !== 'string' ||
      typeof packet.value !== 'number' ||
      !Number.isFinite(packet.value)) {
    rejectedCount += 1;
    rejectMessage('missing or invalid measurement fields', topic);
    return;
  }
  if (runId && runId !== packet.run_id) {
    conflictingRunIdCount += 1;
    rejectMessage('another run_id is already being measured', topic);
    return;
  }
  if (!runId && packet.sensor_sequence !== 1) {
    packetsBeforeFirstSequence += 1;
    return;
  }

  const receivedAtMs = Date.now();
  if (!runId) {
    runId = packet.run_id;
    firstReceivedAtMs = receivedAtMs;
    clearTimeout(firstPacketTimer);
    firstPacketTimer = null;
    collectionTimer = setTimeout(
      () => finalize('five_minute_window_and_grace_elapsed'),
      TEST_DURATION_MS + COLLECTION_GRACE_MS,
    );
    openRunFiles(runId);
  }

  lastReceivedAtMs = receivedAtMs;
  sourceUptimes.push(packet.sampled_uptime_ms);
  const alreadyReceived = receivedBySensor[sensor].has(packet.sensor_sequence);
  if (alreadyReceived) duplicateCount += 1;
  else receivedBySensor[sensor].add(packet.sensor_sequence);

  const row = [
    packet.device_id,
    packet.run_id,
    sensor,
    packet.sensor_sequence,
    packet.expected_packets_per_sensor,
    packet.message_id,
    packet.value,
    packet.sampled_uptime_ms,
    new Date(receivedAtMs).toISOString(),
    alreadyReceived,
  ].map(csvEscape).join(',');
  if (!csvStream.write(`${row}\r\n`)) {
    console.warn('[csv] write buffer is full; data is queued by the stream');
  }
});

client.on('reconnect', () => console.warn('[mqtt] reconnecting'));
client.on('error', error => console.error('[mqtt] error:', error.message));

process.on('SIGINT', () => finalize('interrupted_by_user'));
process.on('SIGTERM', () => finalize('terminated'));

firstPacketTimer = setTimeout(
  () => stopWithoutRun('no valid packet arrived before the startup timeout'),
  FIRST_PACKET_TIMEOUT_MS,
);
