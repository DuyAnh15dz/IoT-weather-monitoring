const mysql = require('mysql2/promise');

const pool = mysql.createPool({
  host: process.env.MYSQL_HOST || '127.0.0.1',
  port: Number(process.env.MYSQL_PORT) || 3306,
  user: process.env.MYSQL_USER || 'iot',
  password: process.env.MYSQL_PASSWORD || '',
  database: process.env.MYSQL_DATABASE || 'iot',
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  timezone: 'Z',
  decimalNumbers: true,
});

async function init() {
  // Preserve the prototype's legacy devices table instead of silently treating
  // its incompatible (id,last_seen) schema as the new document-B schema.
  const [deviceTable] = await pool.query(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA=? AND TABLE_NAME='devices'`,
    [process.env.MYSQL_DATABASE || 'iot']
  );
  if (deviceTable.length && !deviceTable.some(column => column.COLUMN_NAME === 'device_id')) {
    const [legacyExists] = await pool.query(
      `SELECT TABLE_NAME FROM information_schema.TABLES
       WHERE TABLE_SCHEMA=? AND TABLE_NAME='devices_legacy'`,
      [process.env.MYSQL_DATABASE || 'iot']
    );
    if (!legacyExists.length) await pool.query('RENAME TABLE devices TO devices_legacy');
    else throw new Error('Legacy devices table exists; refusing to overwrite it. Review devices_legacy manually.');
  }
  // Initial schema migration. Kept idempotent so a fresh container can start safely.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS devices (
      device_id VARCHAR(64) PRIMARY KEY,
      device_name VARCHAR(100) NULL,
      location_label VARCHAR(255) NULL,
      last_seen_at DATETIME(3) NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'unknown',
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
        ON UPDATE CURRENT_TIMESTAMP(3)
    ) ENGINE=InnoDB
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS sensor_readings (
      id BIGINT PRIMARY KEY AUTO_INCREMENT,
      device_id VARCHAR(64) NOT NULL,
      data_origin VARCHAR(16) NOT NULL DEFAULT 'device',
      temperature_c DECIMAL(6,2) NULL,
      humidity_percent DECIMAL(6,2) NULL,
      light_level DECIMAL(12,2) NULL,
      wind_speed_mps DECIMAL(8,2) NULL,
      recorded_at DATETIME(3) NOT NULL,
      received_at DATETIME(3) NOT NULL,
      message_id VARCHAR(100) NULL,
      INDEX idx_readings_device_recorded (device_id, recorded_at),
      INDEX idx_readings_device_origin_recorded (device_id, data_origin, recorded_at),
      INDEX idx_readings_recorded (recorded_at),
      CONSTRAINT fk_readings_device FOREIGN KEY (device_id)
        REFERENCES devices(device_id)
    ) ENGINE=InnoDB
  `);
  const [readingOriginColumn] = await pool.query(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA=? AND TABLE_NAME='sensor_readings' AND COLUMN_NAME='data_origin'`,
    [process.env.MYSQL_DATABASE || 'iot']
  );
  if (!readingOriginColumn.length) {
    await pool.query("ALTER TABLE sensor_readings ADD COLUMN data_origin VARCHAR(16) NOT NULL DEFAULT 'device' AFTER device_id");
  }
  const [readingOriginIndex] = await pool.query(
    `SELECT INDEX_NAME FROM information_schema.STATISTICS
     WHERE TABLE_SCHEMA=? AND TABLE_NAME='sensor_readings' AND INDEX_NAME='idx_readings_device_origin_recorded'`,
    [process.env.MYSQL_DATABASE || 'iot']
  );
  if (!readingOriginIndex.length) {
    await pool.query('ALTER TABLE sensor_readings ADD INDEX idx_readings_device_origin_recorded (device_id, data_origin, recorded_at)');
  }
  await pool.query(`UPDATE sensor_readings SET data_origin='simulation'
    WHERE data_origin='device' AND (message_id LIKE 'threshold-%' OR device_id REGEXP '^SIM_THRESHOLD_')`);
  await pool.query(`UPDATE devices SET status='simulated' WHERE device_id REGEXP '^SIM_THRESHOLD_'`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS external_weather_readings (
      id BIGINT PRIMARY KEY AUTO_INCREMENT,
      provider VARCHAR(32) NOT NULL,
      location_label VARCHAR(255) NOT NULL,
      wind_speed_mps DECIMAL(8,3) NOT NULL,
      wind_degree SMALLINT UNSIGNED NOT NULL,
      wind_dir VARCHAR(8) NOT NULL,
      gust_mps DECIMAL(8,3) NOT NULL,
      cloud_cover_percent TINYINT UNSIGNED NULL,
      recorded_at DATETIME(3) NOT NULL,
      received_at DATETIME(3) NOT NULL,
      INDEX idx_external_weather_recorded (recorded_at),
      INDEX idx_external_weather_location_recorded (location_label, recorded_at)
    ) ENGINE=InnoDB
  `);
  const [weatherColumns] = await pool.query(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA=? AND TABLE_NAME='external_weather_readings' AND COLUMN_NAME='cloud_cover_percent'`,
    [process.env.MYSQL_DATABASE || 'iot']
  );
  if (!weatherColumns.length) {
    await pool.query('ALTER TABLE external_weather_readings ADD COLUMN cloud_cover_percent TINYINT UNSIGNED NULL AFTER gust_mps');
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS alerts (
      id BIGINT PRIMARY KEY AUTO_INCREMENT,
      device_id VARCHAR(64) NOT NULL,
      data_origin VARCHAR(16) NOT NULL DEFAULT 'device',
      rule_code VARCHAR(64) NOT NULL,
      message VARCHAR(255) NOT NULL,
      triggered_at DATETIME(3) NOT NULL,
      cleared_at DATETIME(3) NULL,
      status VARCHAR(20) NOT NULL DEFAULT 'active',
      command_id VARCHAR(100) NULL,
      source VARCHAR(64) NOT NULL DEFAULT 'sensor',
      source_id VARCHAR(128) NULL,
      source_url VARCHAR(500) NULL,
      alert_field VARCHAR(64) NULL,
      comparison_operator VARCHAR(16) NULL,
      measured_value DECIMAL(10,3) NULL,
      threshold_value DECIMAL(10,3) NULL,
      unit VARCHAR(16) NULL,
      oled_message VARCHAR(64) NULL,
      INDEX idx_alerts_device_status (device_id, status, triggered_at),
      CONSTRAINT fk_alerts_device FOREIGN KEY (device_id)
        REFERENCES devices(device_id)
    ) ENGINE=InnoDB
  `);
  for (const [column, definition] of [
    ['data_origin', "VARCHAR(16) NOT NULL DEFAULT 'device'"],
    ['source', "VARCHAR(64) NOT NULL DEFAULT 'sensor'"],
    ['source_id', 'VARCHAR(128) NULL'],
    ['source_url', 'VARCHAR(500) NULL'],
    ['alert_field', 'VARCHAR(64) NULL'],
    ['comparison_operator', 'VARCHAR(16) NULL'],
    ['measured_value', 'DECIMAL(10,3) NULL'],
    ['threshold_value', 'DECIMAL(10,3) NULL'],
    ['unit', 'VARCHAR(16) NULL'],
    ['oled_message', 'VARCHAR(64) NULL'],
  ]) {
    const [present] = await pool.query(
      `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME='alerts' AND COLUMN_NAME=?`,
      [process.env.MYSQL_DATABASE || 'iot', column]
    );
    if (!present.length) await pool.query(`ALTER TABLE alerts ADD COLUMN ${column} ${definition}`);
  }
  const [sourceIndex] = await pool.query(
    `SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=? AND TABLE_NAME='alerts' AND INDEX_NAME='uniq_alert_source_id'`,
    [process.env.MYSQL_DATABASE || 'iot']
  );
  if (!sourceIndex.length) await pool.query('ALTER TABLE alerts ADD UNIQUE INDEX uniq_alert_source_id (source_id)');
}

async function ensureDevice(conn, deviceId, status = 'online', seenAt = new Date()) {
  await conn.query(
    `INSERT INTO devices (device_id, last_seen_at, status)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE last_seen_at=VALUES(last_seen_at), status=VALUES(status)`,
    [deviceId, seenAt, status]
  );
}

async function saveReading(reading) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    if (reading.dataOrigin === 'simulation') {
      await conn.query("INSERT IGNORE INTO devices (device_id, status) VALUES (?, 'simulated')", [reading.deviceId]);
    } else {
      await ensureDevice(conn, reading.deviceId, 'online', reading.receivedAt);
    }
    const [result] = await conn.query(
      `INSERT INTO sensor_readings
       (device_id, data_origin, temperature_c, humidity_percent, light_level, wind_speed_mps,
        recorded_at, received_at, message_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        reading.deviceId, reading.dataOrigin || 'device', reading.temperature_c ?? null,
        reading.humidity_percent ?? null, reading.light_level ?? null,
        reading.wind_speed_mps ?? null, reading.recordedAt,
        reading.receivedAt, reading.messageId ?? null
      ]
    );
    await conn.commit();
    return result.insertId;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

async function updateDevice(deviceId, status, seenAt = new Date()) {
  await pool.query(
    `INSERT INTO devices (device_id, last_seen_at, status)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE last_seen_at=VALUES(last_seen_at), status=VALUES(status)`,
    [deviceId, seenAt, status]
  );
}

async function latest(deviceId, dataOrigin = 'device') {
  const fields = ['temperature_c', 'humidity_percent', 'light_level', 'wind_speed_mps'];
  const queries = fields.map(field =>
    `SELECT * FROM sensor_readings
     WHERE device_id=? AND data_origin=? AND ${field} IS NOT NULL
     ORDER BY recorded_at DESC, id DESC LIMIT 1`
  );
  const rows = [];
  for (const query of queries) {
    const [result] = await pool.query(query, [deviceId, dataOrigin]);
    rows.push(...result);
  }
  return rows.sort((a, b) => new Date(a.recorded_at) - new Date(b.recorded_at));
}

async function history({ deviceId, from, to, limit, dataOrigin = 'device' }) {
  const [rows] = await pool.query(
    `SELECT * FROM sensor_readings
     WHERE device_id=? AND data_origin=? AND recorded_at >= ? AND recorded_at <= ?
     ORDER BY recorded_at DESC, id DESC LIMIT ?`,
    [deviceId, dataOrigin, from, to, limit]
  );
  return rows.reverse();
}

async function saveExternalWeather(reading) {
  const [result] = await pool.query(
    `INSERT INTO external_weather_readings
     (provider, location_label, wind_speed_mps, wind_degree, wind_dir, gust_mps, cloud_cover_percent, recorded_at, received_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [reading.provider, reading.location, reading.windSpeedMps, reading.windDegree,
      reading.windDir, reading.gustMps, reading.cloudCoverPercent, reading.recordedAt, reading.receivedAt]
  );
  return result.insertId;
}

async function latestExternalWeather() {
  const [rows] = await pool.query('SELECT * FROM external_weather_readings ORDER BY recorded_at DESC, id DESC LIMIT 1');
  return rows[0] || null;
}

async function externalWeatherHistory({ from, to, limit }) {
  const [rows] = await pool.query(
    `SELECT * FROM external_weather_readings WHERE recorded_at >= ? AND recorded_at <= ?
     ORDER BY recorded_at DESC, id DESC LIMIT ?`, [from, to, limit]);
  return rows.reverse();
}

async function devices() {
  const [rows] = await pool.query('SELECT * FROM devices ORDER BY device_id');
  const staleAfterMs = Math.max(60_000, Number(process.env.DEVICE_STALE_AFTER_MS) || 180_000);
  const now = Date.now();
  return rows.map(row => ({ ...row,
    status: row.status === 'online' && (!row.last_seen_at || now - new Date(row.last_seen_at).getTime() > staleAfterMs)
      ? 'stale' : row.status }));
}

async function alerts(deviceId) {
  const [rows] = await pool.query(
    `SELECT * FROM alerts WHERE (? IS NULL OR device_id=?)
     ORDER BY triggered_at DESC LIMIT 500`,
    [deviceId || null, deviceId || null]
  );
  return rows;
}

async function createAlert({ deviceId, ruleCode, message, commandId, source = 'sensor', sourceId = null, sourceUrl = null,
  dataOrigin = 'device', field = null, operator = null, measuredValue = null, threshold = null, unit = null, oledMessage = null }) {
  const [result] = await pool.query(
    `INSERT IGNORE INTO alerts (device_id, data_origin, rule_code, message, triggered_at, status, command_id, source, source_id, source_url,
       alert_field, comparison_operator, measured_value, threshold_value, unit, oled_message)
     VALUES (?, ?, ?, ?, NOW(3), 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [deviceId, dataOrigin, ruleCode, message, commandId, source, sourceId, sourceUrl, field, operator, measuredValue, threshold, unit, oledMessage]
  );
  return result.insertId;
}

async function clearAlert(deviceId, ruleCode) {
  await pool.query(
    `UPDATE alerts SET status='cleared', cleared_at=NOW(3)
     WHERE device_id=? AND rule_code=? AND status='active'`,
    [deviceId, ruleCode]
  );
}

async function acknowledgeAlerts(deviceId) {
  await pool.query(
    `UPDATE alerts SET status='acknowledged', cleared_at=NOW(3)
     WHERE device_id=? AND status='active'`, [deviceId]
  );
}

async function ping() {
  await pool.query('SELECT 1');
}

module.exports = { init, saveReading, updateDevice, latest, history, saveExternalWeather, latestExternalWeather, externalWeatherHistory, devices, alerts, createAlert, clearAlert, acknowledgeAlerts, ping };
