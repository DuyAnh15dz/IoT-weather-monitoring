const crypto = require('crypto');

function envNumber(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function configuredRules() {
  const definitions = [
    ['heat', 'temperature_c', 'ALERT_TEMPERATURE_HIGH_C', 'above', 40, 'Cảnh báo nắng nóng: nhiệt độ từ 40°C trở lên'],
    ['cold', 'temperature_c', 'ALERT_TEMPERATURE_LOW_C', 'below', 15, 'Cảnh báo rét: nhiệt độ 15°C trở xuống'],
    ['humidity_high', 'humidity_percent', 'ALERT_HUMIDITY_PERCENT', 'above', 85, 'Độ ẩm cao (không đồng nghĩa chắc chắn sẽ mưa)'],
    ['wind_speed', 'wind_speed_mps', 'ALERT_WIND_SPEED_MPS', 'above', null, 'Tốc độ gió vượt ngưỡng cấu hình'],
  ];
  return definitions.flatMap(([code, field, env, direction, fallback, message]) => {
    const threshold = envNumber(env, fallback);
    return threshold === null ? [] : [{ code, field, threshold, direction, message }];
  });
}

function breached(rule, value) {
  return rule.direction === 'below' ? value <= rule.threshold : value >= rule.threshold;
}

function alertDisplay(rule) {
  return ({ heat: 'NANG NONG', cold: 'RET', humidity_high: 'DO AM CAO', wind_speed: 'GIO MANH' })[rule.code] || 'CANH BAO';
}

function unitFor(field) {
  return ({ temperature_c: 'C', humidity_percent: '%', wind_speed_mps: 'm/s' })[field] || '';
}

class RuleEngine {
  constructor() {
    this.rules = configuredRules();
    this.since = new Map();
    this.active = new Set();
    this.acknowledged = new Set();
    this.durationMs = Math.max(0, envNumber('ALERT_REQUIRED_DURATION_MS', 0));
  }

  setThresholds(thresholds) {
    const values = new Map((thresholds || []).map(item => [item.code, Number(item.threshold)]));
    this.rules = configuredRules().map(rule => values.has(rule.code) ? { ...rule, threshold: values.get(rule.code) } : rule);
  }

  restoreActive(alerts) {
    for (const alert of alerts || []) {
      const key = `${alert.device_id}:${alert.rule_code}`;
      if (alert.status === 'active') this.active.add(key);
      if (alert.status === 'acknowledged') this.acknowledged.add(key);
    }
  }

  async evaluate(deviceId, field, value, publishCommand, db, broadcast) {
    for (const rule of this.rules.filter(item => item.field === field)) {
      const key = `${deviceId}:${rule.code}`;
      if (this.active.has(key)) continue; // Alerts are latched until dashboard acknowledgement.
      const condition = breached(rule, value);
      if (this.acknowledged.has(key)) {
        if (!condition) { this.acknowledged.delete(key); this.since.delete(key); }
        continue;
      }
      if (!condition) { this.since.delete(key); continue; }
      if (!this.since.has(key)) this.since.set(key, Date.now());
      if (Date.now() - this.since.get(key) < this.durationMs) continue;

      const commandId = crypto.randomUUID();
      const unit = unitFor(rule.field);
      const oledMessage = alertDisplay(rule);
      const inserted = await db.createAlert({ deviceId, ruleCode: rule.code, message: rule.message, commandId,
        field: rule.field, operator: rule.direction, measuredValue: value, threshold: rule.threshold, unit, oledMessage });
      if (!inserted) { this.active.add(key); continue; }
      this.active.add(key);
      const excess = rule.direction === 'below' ? rule.threshold - value : value - rule.threshold;
      await publishCommand({ command_id: commandId, device_id: deviceId, alert: true, led: true, buzzer: true,
        reason: rule.code, alert_field: rule.field, comparison_operator: rule.direction,
        measured_value: value, threshold_value: rule.threshold, unit, alert_message: rule.message, oled_message: oledMessage });
      broadcast({ type: 'alert.triggered', device_id: deviceId, rule_code: rule.code, message: rule.message,
        measured_value: value, threshold_value: rule.threshold, excess_value: excess, unit,
        alert_field: rule.field, comparison_operator: rule.direction, oled_message: oledMessage, command_id: commandId });
    }
  }

  async acknowledge(deviceId, publishCommand, db, broadcast) {
    const commandId = crypto.randomUUID();
    await publishCommand({ command_id: commandId, device_id: deviceId, alert: false, led: false, buzzer: false, reason: 'dashboard_acknowledged' });
    const activeAlerts = (await db.alerts(deviceId)).filter(alert => alert.status === 'active');
    for (const key of [...this.active]) {
      if (key.startsWith(`${deviceId}:`)) {
        this.active.delete(key);
        this.since.delete(key);
        this.acknowledged.add(key);
      }
    }
    await db.acknowledgeAlerts(deviceId);
    this.restoreActive((await db.alerts(deviceId)).filter(alert => alert.status === 'acknowledged'));
    for (const alert of activeAlerts) broadcast({ type: 'alert.cleared', device_id: deviceId,
      rule_code: alert.rule_code, command_id: commandId, acknowledged: true });
    return commandId;
  }
}

module.exports = { RuleEngine, configuredRules };
