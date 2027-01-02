const mysql = require('mysql2/promise');
const crypto = require('crypto');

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
  allowPublicKeyRetrieval: process.env.MYSQL_ALLOW_PUBLIC_KEY_RETRIEVAL === 'true',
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
  await pool.query("CREATE TABLE IF NOT EXISTS businesses (id BIGINT PRIMARY KEY AUTO_INCREMENT, name VARCHAR(160) NOT NULL, region VARCHAR(160) NULL, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)) ENGINE=InnoDB");
  await pool.query("CREATE TABLE IF NOT EXISTS users (id BIGINT PRIMARY KEY AUTO_INCREMENT, business_id BIGINT NOT NULL, username VARCHAR(100) NOT NULL UNIQUE, display_name VARCHAR(160) NOT NULL, role VARCHAR(24) NOT NULL DEFAULT 'admin', password_salt CHAR(32) NOT NULL, password_hash CHAR(128) NOT NULL, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), CONSTRAINT fk_users_business FOREIGN KEY (business_id) REFERENCES businesses(id)) ENGINE=InnoDB");
  await pool.query("CREATE TABLE IF NOT EXISTS farm_units (id BIGINT PRIMARY KEY AUTO_INCREMENT, business_id BIGINT NOT NULL, unit_type ENUM('plot','pond') NOT NULL, name VARCHAR(120) NOT NULL, area_ha DECIMAL(10,3) NOT NULL, crop_species VARCHAR(120) NOT NULL, cultivation_method VARCHAR(160) NULL, irrigation_schedule VARCHAR(255) NULL, planting_date DATE NULL, cycle_stage VARCHAR(120) NULL, stocked_count INT UNSIGNED NULL, pond_depth_m DECIMAL(7,2) NULL, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3), INDEX idx_farm_units_business (business_id, unit_type, name), CONSTRAINT fk_farm_units_business FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE CASCADE) ENGINE=InnoDB");

  await pool.query("CREATE TABLE IF NOT EXISTS knowledge_documents (id BIGINT PRIMARY KEY AUTO_INCREMENT, business_id BIGINT NOT NULL, title VARCHAR(200) NOT NULL, source_type ENUM('url','file') NOT NULL, source_url VARCHAR(2048) NULL, original_filename VARCHAR(255) NULL, mime_type VARCHAR(120) NULL, extracted_text MEDIUMTEXT NOT NULL, created_by BIGINT NULL, created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), INDEX idx_knowledge_business_created (business_id, created_at), CONSTRAINT fk_knowledge_business FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE CASCADE) ENGINE=InnoDB");
  await pool.query("CREATE TABLE IF NOT EXISTS alert_thresholds (business_id BIGINT NOT NULL, rule_code VARCHAR(40) NOT NULL, threshold_value DECIMAL(10,3) NOT NULL, updated_by BIGINT NULL, updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3), PRIMARY KEY (business_id, rule_code), CONSTRAINT fk_threshold_business FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE CASCADE, CONSTRAINT fk_threshold_updated_by FOREIGN KEY (updated_by) REFERENCES users(id) ON DELETE SET NULL) ENGINE=InnoDB");
  await pool.query("CREATE TABLE IF NOT EXISTS alert_threshold_history (id BIGINT PRIMARY KEY AUTO_INCREMENT, business_id BIGINT NOT NULL, rule_code VARCHAR(40) NOT NULL, old_value DECIMAL(10,3) NOT NULL, new_value DECIMAL(10,3) NOT NULL, changed_by BIGINT NULL, changed_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), INDEX idx_threshold_history_business (business_id, changed_at), CONSTRAINT fk_threshold_history_business FOREIGN KEY (business_id) REFERENCES businesses(id) ON DELETE CASCADE, CONSTRAINT fk_threshold_history_user FOREIGN KEY (changed_by) REFERENCES users(id) ON DELETE SET NULL) ENGINE=InnoDB");
  const adminUsername = process.env.DEMO_ADMIN_USERNAME || 'owner';
  const adminPassword = process.env.DEMO_ADMIN_PASSWORD || '';
  let businessId = null;
  async function ensureDemoAccount(account, expectedBusinessId = null) {
    if (!account.username || !account.password) return null;
    const [existing] = await pool.query('SELECT id, business_id, password_salt, password_hash FROM users WHERE username=? LIMIT 1', [account.username]);
    if (existing.length) {
      const user = existing[0];
      const stored = Buffer.from(user.password_hash, 'hex');
      const derived = Buffer.from(crypto.scryptSync(account.password, user.password_salt, 64).toString('hex'), 'hex');
      const passwordMatches = stored.length === derived.length && crypto.timingSafeEqual(stored, derived);
      if (!passwordMatches || user.business_id !== expectedBusinessId) {
        const salt = crypto.randomBytes(16).toString('hex');
        const passwordHash = crypto.scryptSync(account.password, salt, 64).toString('hex');
        await pool.query('UPDATE users SET business_id=?, display_name=?, role=?, password_salt=?, password_hash=? WHERE id=?',
          [expectedBusinessId || user.business_id, account.displayName, account.role, salt, passwordHash, user.id]);
      }
      return expectedBusinessId || user.business_id;
    }
    const salt = crypto.randomBytes(16).toString('hex');
    const passwordHash = crypto.scryptSync(account.password, salt, 64).toString('hex');
    if (expectedBusinessId) {
      await pool.query('INSERT INTO users (business_id, username, display_name, role, password_salt, password_hash) VALUES (?, ?, ?, ?, ?, ?)',
        [expectedBusinessId, account.username, account.displayName, account.role, salt, passwordHash]);
      return expectedBusinessId;
    }
    const businessName = process.env.DEMO_BUSINESS_NAME || 'Trang trại demo';
    const region = process.env.DEMO_BUSINESS_REGION || '';
    await pool.query('INSERT INTO businesses (name, region) VALUES (?, ?)', [businessName, region || null]);
    const [businessRows] = await pool.query('SELECT id FROM businesses WHERE name=? ORDER BY id DESC LIMIT 1', [businessName]);
    await pool.query('INSERT INTO users (business_id, username, display_name, role, password_salt, password_hash) VALUES (?, ?, ?, ?, ?, ?)',
      [businessRows[0].id, account.username, account.displayName, account.role, salt, passwordHash]);
    return businessRows[0].id;
  }
  if (adminPassword) {
    businessId = await ensureDemoAccount({ username: adminUsername, password: adminPassword, displayName: process.env.DEMO_ADMIN_NAME || 'Chủ trang trại', role: 'admin' });
  }
  if (businessId) {
    const demoAccounts = [
      { username: process.env.DEMO_MANAGER_USERNAME || 'manager', password: process.env.DEMO_MANAGER_PASSWORD || '', displayName: process.env.DEMO_MANAGER_NAME || 'Quản lý', role: 'manager' },
      { username: process.env.DEMO_GUEST_USERNAME || 'guest', password: process.env.DEMO_GUEST_PASSWORD || '', displayName: process.env.DEMO_GUEST_NAME || 'Khách xem', role: 'guest' },
    ];
    for (const account of demoAccounts) {
      if (account.username === adminUsername) continue;
      await ensureDemoAccount(account, businessId);
    }
  }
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

async function findUserByUsername(username) {
  const [rows] = await pool.query("SELECT u.id, u.business_id, u.username, u.display_name, u.role, u.password_salt, u.password_hash, b.name AS business_name FROM users u JOIN businesses b ON b.id=u.business_id WHERE u.username=? LIMIT 1", [username]);
  return rows[0] || null;
}

async function updateUserDisplayName(userId, displayName) {
  await pool.query('UPDATE users SET display_name=? WHERE id=?', [displayName, userId]);
}
async function getBusinessProfile(businessId) {
  const [rows] = await pool.query('SELECT id, name, region FROM businesses WHERE id=? LIMIT 1', [businessId]);
  if (!rows.length) return null;
  return { ...rows[0], units: await farmUnits(businessId) };
}

async function farmUnits(businessId) {
  const [rows] = await pool.query("SELECT id, unit_type, name, area_ha, crop_species, cultivation_method, irrigation_schedule, planting_date, cycle_stage, stocked_count, pond_depth_m, created_at, updated_at FROM farm_units WHERE business_id=? ORDER BY unit_type, name", [businessId]);
  return rows;
}

async function createFarmUnit(businessId, unit) {
  const [result] = await pool.query("INSERT INTO farm_units (business_id, unit_type, name, area_ha, crop_species, cultivation_method, irrigation_schedule, planting_date, cycle_stage, stocked_count, pond_depth_m) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [businessId, unit.unit_type, unit.name, unit.area_ha, unit.crop_species, unit.cultivation_method || null, unit.irrigation_schedule || null, unit.planting_date || null, unit.cycle_stage || null, unit.stocked_count ?? null, unit.pond_depth_m ?? null]);
  return result.insertId;
}

async function deleteFarmUnit(businessId, id) {
  const [result] = await pool.query('DELETE FROM farm_units WHERE id=? AND business_id=?', [id, businessId]);
  return result.affectedRows > 0;
}

async function knowledgeDocuments(businessId) {
  const [rows] = await pool.query('SELECT id, title, source_type, source_url, original_filename, mime_type, CHAR_LENGTH(extracted_text) AS character_count, created_at FROM knowledge_documents WHERE business_id=? ORDER BY created_at DESC, id DESC', [businessId]);
  return rows;
}

async function knowledgeText(businessId) {
  const [rows] = await pool.query('SELECT id, title, source_url, original_filename, extracted_text FROM knowledge_documents WHERE business_id=? ORDER BY id DESC LIMIT 100', [businessId]);
  return rows;
}

async function createKnowledgeDocument(businessId, document) {
  const [result] = await pool.query('INSERT INTO knowledge_documents (business_id, title, source_type, source_url, original_filename, mime_type, extracted_text, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [businessId, document.title, document.source_type, document.source_url || null, document.original_filename || null, document.mime_type || null, document.extracted_text, document.created_by || null]);
  return result.insertId;
}

async function deleteKnowledgeDocument(businessId, id) {
  const [result] = await pool.query('DELETE FROM knowledge_documents WHERE id=? AND business_id=?', [id, businessId]);
  return result.affectedRows > 0;
}
async function alertThresholds(businessId, defaults) {
  const [rows] = await pool.query('SELECT rule_code, threshold_value FROM alert_thresholds WHERE business_id=?', [businessId]);
  const stored = new Map(rows.map(row => [row.rule_code, Number(row.threshold_value)]));
  return defaults.map(rule => ({ code: rule.code, field: rule.field, direction: rule.direction, message: rule.message,
    default_threshold: rule.threshold, threshold: stored.has(rule.code) ? stored.get(rule.code) : rule.threshold, customized: stored.has(rule.code) }));
}
async function alertThresholdHistory(businessId, limit = 50) {
  const sql = "SELECT h.rule_code, h.old_value, h.new_value, h.changed_at, COALESCE(u.display_name, 'Tài khoản đã xóa') AS changed_by_name, u.username AS changed_by_username " +
    'FROM alert_threshold_history h LEFT JOIN users u ON u.id=h.changed_by WHERE h.business_id=? ORDER BY h.changed_at DESC, h.id DESC LIMIT ?';
  const [rows] = await pool.query(sql, [businessId, Math.min(Math.max(Number(limit) || 50, 1), 100)]);
  return rows;
}
async function updateAlertThresholds(businessId, values, changedBy, defaults) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    for (const rule of defaults) {
      const newValue = Number(values[rule.code]);
      const [rows] = await conn.query('SELECT threshold_value FROM alert_thresholds WHERE business_id=? AND rule_code=? FOR UPDATE', [businessId, rule.code]);
      const oldValue = rows.length ? Number(rows[0].threshold_value) : Number(rule.threshold);
      if (oldValue === newValue) continue;
      await conn.query('INSERT INTO alert_thresholds (business_id, rule_code, threshold_value, updated_by) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE threshold_value=VALUES(threshold_value), updated_by=VALUES(updated_by), updated_at=CURRENT_TIMESTAMP(3)', [businessId, rule.code, newValue, changedBy]);
      await conn.query('INSERT INTO alert_threshold_history (business_id, rule_code, old_value, new_value, changed_by) VALUES (?, ?, ?, ?, ?)', [businessId, rule.code, oldValue, newValue, changedBy]);
    }
    await conn.commit();
  } catch (error) { await conn.rollback(); throw error; }
  finally { conn.release(); }
  return alertThresholds(businessId, defaults);
}

async function ping() {
  await pool.query('SELECT 1');
}

module.exports = { init, saveReading, updateDevice, latest, history, saveExternalWeather, latestExternalWeather, externalWeatherHistory, devices, alerts, createAlert, clearAlert, acknowledgeAlerts, findUserByUsername, updateUserDisplayName, getBusinessProfile, farmUnits, createFarmUnit, deleteFarmUnit, knowledgeDocuments, knowledgeText, createKnowledgeDocument, deleteKnowledgeDocument, alertThresholds, alertThresholdHistory, updateAlertThresholds, ping };
