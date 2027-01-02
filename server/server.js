const path = require('path');
const fs = require('fs');
const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\\r?\\n/)) {
    const match = line.match(/^\\s*([A-Za-z_][A-Za-z0-9_]*)\\s*=\\s*(.*)\\s*$/);
    if (match && process.env[match[1]] === undefined) process.env[match[1]] = match[2].replace(/^['"]|['"]$/g, '');
  }
}
const http = require('http');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');
const mqtt = require('mqtt');
const crypto = require('crypto');
const db = require('./db');
const { RuleEngine, configuredRules } = require('./rules');
const weatherApi = require('./weatherapi');
const nchmf = require('./nchmf');
const advisor = require('./advisor');
const knowledge = require('./knowledge');
const multer = require('multer');
const auth = require('./auth');

const PORT = Number(process.env.PORT) || 3000;
const DEVICE_ID = process.env.DEVICE_ID || 'ESP32_01';
const WEATHER_API_KEY = process.env.WEATHER_API_KEY || '';
const WEATHER_LOCATION = process.env.WEATHER_LOCATION || '';
const WEATHER_POLL_INTERVAL_MS = Math.max(60_000, Number(process.env.WEATHER_POLL_INTERVAL_MS) || 60_000);
const WEATHER_MAX_AGE_MS = Math.max(60_000, Number(process.env.WEATHER_MAX_AGE_MS) || 1_800_000);
const NCHMF_POLL_INTERVAL_MS = Math.max(60_000, Number(process.env.NCHMF_POLL_INTERVAL_MS) || 300_000);
const MQTT_URL = process.env.MQTT_URL || 'mqtt://127.0.0.1:1883';
const CONTROL_TOPIC = process.env.MQTT_CONTROL_TOPIC || 'device/control';
const WEATHER_DEVICE_TOPIC = 'weather/current';
const TOPICS = (process.env.MQTT_TOPICS || 'sensor/temperature,sensor/humidity,sensor/wind_speed,device/status')
  .split(',').map(s => s.trim()).filter(Boolean);
const SENSOR_FIELDS = {
  temperature: 'temperature_c',
  humidity: 'humidity_percent',
  wind_speed: 'wind_speed_mps',
};
const SENSOR_RANGES = {
  temperature_c: [-50, 100],
  humidity_percent: [0, 100],
  wind_speed_mps: [0, 150],
};

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '32kb' }));
// Lightweight in-memory request limiter (per process/IP); production deployments
// behind a proxy should configure trust proxy and a shared limiter if needed.
const requestCounts = new Map();
app.use((req, res, next) => {
  const key = req.ip;
  const now = Date.now();
  const entry = requestCounts.get(key);
  if (!entry || now - entry.start >= 60_000) requestCounts.set(key, { start: now, count: 1 });
  else if (++entry.count > 300) return res.status(429).json({ error: 'rate limit exceeded' });
  next();
});
app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/v1/auth/login', async (req, res) => {
  const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  if (!username || !password || username.length > 100 || password.length > 200) {
    return res.status(400).json({ error: { code: 'INVALID_CREDENTIALS', message: 'Hãy nhập tên đăng nhập và mật khẩu.' } });
  }
  try {
    const user = await auth.login(db, username, password, res);
    if (!user) return res.status(401).json({ error: { code: 'LOGIN_FAILED', message: 'Tên đăng nhập hoặc mật khẩu chưa đúng.' } });
    res.json({ user });
  } catch (error) {
    log('error', 'login failed', { error: error.message });
    res.status(500).json({ error: { code: 'LOGIN_ERROR', message: 'Không thể đăng nhập lúc này.' } });
  }
});
app.get('/api/v1/auth/session', auth.requireSession, (req, res) => res.json({ user: req.user }));
app.post('/api/v1/auth/logout', auth.requireSession, (req, res) => { auth.logout(req, res); res.json({ ok: true }); });
app.use('/api', auth.requireSession);

app.patch('/api/v1/account/profile', auth.requireAdmin, async (req, res) => {
  const displayName = typeof req.body?.display_name === 'string' ? req.body.display_name.trim() : '';
  if (!displayName || displayName.length > 120) {
    return res.status(400).json({ error: { message: 'Tên hiển thị cần từ 1 đến 120 ký tự.' } });
  }
  try {
    await db.updateUserDisplayName(req.user.id, displayName);
    req.user.display_name = displayName;
    res.json({ user: req.user });
  } catch (error) {
    log('error', 'account profile update failed', { error: error.message });
    res.status(500).json({ error: { message: 'Không lưu được tên hiển thị.' } });
  }
});
app.get('/api/v1/business/profile', async (req, res) => {
  try { res.json(await db.getBusinessProfile(req.user.business_id)); }
  catch (error) { log('error', 'business profile query failed', { error: error.message }); res.status(500).json({ error: { message: 'Không tải được hồ sơ doanh nghiệp.' } }); }
});
app.get('/api/v1/farm-units', async (req, res) => {
  try { res.json(await db.farmUnits(req.user.business_id)); }
  catch (error) { log('error', 'farm units query failed', { error: error.message }); res.status(500).json({ error: { message: 'Không tải được danh sách khu và ao.' } }); }
});
app.post('/api/v1/farm-units', auth.requireAdmin, async (req, res) => {
  const body = req.body || {};
  const type = body.unit_type;
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  const cropSpecies = typeof body.crop_species === 'string' ? body.crop_species.trim() : '';
  const area = Number(body.area_ha);
  if (!['plot', 'pond'].includes(type) || !name || name.length > 120 || !cropSpecies || cropSpecies.length > 120 || !Number.isFinite(area) || area <= 0 || area > 100000) {
    return res.status(400).json({ error: { message: 'Nhập loại khu vực, tên, diện tích lớn hơn 0 và cây trồng/loài nuôi hợp lệ.' } });
  }
  const stockedCount = body.stocked_count === '' || body.stocked_count == null ? null : Number(body.stocked_count);
  const pondDepth = body.pond_depth_m === '' || body.pond_depth_m == null ? null : Number(body.pond_depth_m);
  if ((stockedCount !== null && (!Number.isInteger(stockedCount) || stockedCount < 0)) || (pondDepth !== null && (!Number.isFinite(pondDepth) || pondDepth <= 0))) {
    return res.status(400).json({ error: { message: 'Số lượng thả phải là số nguyên không âm; độ sâu ao phải lớn hơn 0.' } });
  }
  const plantingDate = body.planting_date ? String(body.planting_date) : null;
  if (plantingDate && !/^\d{4}-\d{2}-\d{2}$/.test(plantingDate)) return res.status(400).json({ error: { message: 'Ngày gieo trồng/thả giống không hợp lệ.' } });
  try {
    const id = await db.createFarmUnit(req.user.business_id, {
      unit_type: type, name, area_ha: area, crop_species: cropSpecies,
      cultivation_method: String(body.cultivation_method || '').trim().slice(0, 160),
      irrigation_schedule: String(body.irrigation_schedule || '').trim().slice(0, 255),
      planting_date: plantingDate, cycle_stage: String(body.cycle_stage || '').trim().slice(0, 120),
      stocked_count: type === 'pond' ? stockedCount : null, pond_depth_m: type === 'pond' ? pondDepth : null,
    });
    res.status(201).json({ id, unit: (await db.farmUnits(req.user.business_id)).find(item => item.id === id) });
  } catch (error) {
    log('error', 'farm unit create failed', { error: error.message });
    res.status(500).json({ error: { message: 'Không lưu được hồ sơ khu vực.' } });
  }
});
app.delete('/api/v1/farm-units/:id', auth.requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: { message: 'Mã khu vực không hợp lệ.' } });
  try {
    const deleted = await db.deleteFarmUnit(req.user.business_id, id);
    if (!deleted) return res.status(404).json({ error: { message: 'Không tìm thấy khu vực.' } });
    res.json({ ok: true });
  } catch (error) {
    log('error', 'farm unit delete failed', { error: error.message });
    res.status(500).json({ error: { message: 'Không xóa được hồ sơ khu vực.' } });
  }
});

app.get('/api/v1/alert-thresholds', async (req, res) => {
  try {
    const defaults = configuredRules();
    const [thresholds, history] = await Promise.all([db.alertThresholds(req.user.business_id, defaults), db.alertThresholdHistory(req.user.business_id, 50)]);
    res.json({ thresholds, history });
  } catch (error) {
    log('error', 'alert threshold query failed', { error: error.message });
    res.status(500).json({ error: { message: 'Không tải được ngưỡng và lịch sử thay đổi.' } });
  }
});
app.put('/api/v1/alert-thresholds', auth.requireThresholdManager, async (req, res) => {
  const defaults = configuredRules();
  const values = req.body?.thresholds;
  if (!values || typeof values !== 'object' || Array.isArray(values) || defaults.some(rule => !Number.isFinite(Number(values[rule.code])))) {
    return res.status(400).json({ error: { message: 'Cần nhập đủ các ngưỡng hợp lệ.' } });
  }
  const ranges = { heat: [20, 60], cold: [-10, 30], humidity_high: [0, 100], wind_speed: [0.1, 150] };
  for (const rule of defaults) {
    const value = Number(values[rule.code]);
    const range = ranges[rule.code] || [-1000, 1000];
    if (value < range[0] || value > range[1]) return res.status(400).json({ error: { message: 'Ngưỡng ' + rule.code + ' phải trong khoảng ' + range[0] + ' đến ' + range[1] + '.' } });
  }
  if (Number(values.cold) >= Number(values.heat)) return res.status(400).json({ error: { message: 'Ngưỡng nhiệt độ thấp phải nhỏ hơn ngưỡng nhiệt độ cao.' } });
  try {
    const thresholds = await db.updateAlertThresholds(req.user.business_id, values, req.user.id, defaults);
    ruleEngine.setThresholds(thresholds);
    log('info', 'alert thresholds updated', { business_id: req.user.business_id, changed_by: req.user.username });
    res.json({ thresholds, history: await db.alertThresholdHistory(req.user.business_id, 50) });
  } catch (error) {
    log('error', 'alert threshold update failed', { error: error.message });
    res.status(500).json({ error: { message: 'Không lưu được ngưỡng cảnh báo.' } });
  }
});

app.post('/api/v1/device/alert', auth.requireAdmin, async (req, res) => {
  if (typeof req.body?.alert !== 'boolean') {
    return res.status(400).json({ error: { message: 'Lệnh cảnh báo không hợp lệ.' } });
  }
  try {
    if (req.body.alert) {
      await publishCommand({ command_id: crypto.randomUUID(), device_id: DEVICE_ID, alert: true, led: true, buzzer: true,
        reason: 'dashboard_manual_command', oled_message: 'KIEM TRA CANH BAO', alert_message: 'Kiểm tra còi và đèn từ dashboard' });
    } else {
      await ruleEngine.acknowledge(DEVICE_ID, publishCommand, db, broadcast);
    }
    res.json({ ok: true });
  } catch (error) {
    log('error', 'manual alert command failed', { error: error.message });
    res.status(503).json({ error: { message: 'Không gửi được lệnh tới ESP32.' } });
  }
});
const knowledgeUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 4 * 1024 * 1024, files: 1 } });
function parseKnowledgeUpload(req, res, next) {
  knowledgeUpload.single('document')(req, res, error => {
    if (!error) return next();
    const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    return res.status(status).json({ error: { message: status === 413 ? 'File vượt giới hạn 4 MB.' : 'Không đọc được file tải lên.' } });
  });
}

app.get('/api/v1/knowledge/guides', (_req, res) => res.json(advisor.getDemoGuides()));
app.get('/api/v1/knowledge', async (req, res) => {
  try { res.json(await db.knowledgeDocuments(req.user.business_id)); }
  catch (error) {
    log('error', 'knowledge list failed', { error: error.message });
    res.status(500).json({ error: { message: 'Không tải được danh sách tài liệu.' } });
  }
});

app.post('/api/v1/knowledge/url', auth.requireThresholdManager, async (req, res) => {
  const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
  const requestedTitle = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
  if (!rawUrl || rawUrl.length > 2048 || requestedTitle.length > 200) {
    return res.status(400).json({ error: { message: 'URL hoặc tiêu đề không hợp lệ.' } });
  }
  try {
    const imported = await knowledge.importUrl(rawUrl);
    const title = (requestedTitle || imported.title || new URL(imported.url).hostname).slice(0, 200);
    const id = await db.createKnowledgeDocument(req.user.business_id, {
      title, source_type: 'url', source_url: imported.url, mime_type: imported.mimeType,
      extracted_text: imported.text, created_by: req.user.id,
    });
    res.status(201).json({ source: (await db.knowledgeDocuments(req.user.business_id)).find(item => item.id === id) });
  } catch (error) {
    log('warn', 'knowledge URL import failed', { error: error.message });
    res.status(422).json({ error: { message: error.message || 'Không nhập được nội dung từ URL.' } });
  }
});

app.post('/api/v1/knowledge/upload', auth.requireThresholdManager, parseKnowledgeUpload, async (req, res) => {
  if (!req.file) return res.status(400).json({ error: { message: 'Chọn một file TXT, Markdown, PDF hoặc DOCX.' } });
  const originalName = path.basename(req.file.originalname || 'tai-lieu');
  const extension = path.extname(originalName).toLowerCase();
  if (!['.txt', '.md', '.pdf', '.docx'].includes(extension)) {
    return res.status(415).json({ error: { message: 'Chỉ hỗ trợ TXT, Markdown, PDF và DOCX.' } });
  }
  const requestedTitle = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
  if (requestedTitle.length > 200) return res.status(400).json({ error: { message: 'Tiêu đề tối đa 200 ký tự.' } });
  try {
    const extracted = knowledge.cleanText(await knowledge.extractBuffer(req.file.buffer, extension, req.file.mimetype || ''));
    if (extracted.length < 80) return res.status(422).json({ error: { message: 'Không trích được đủ văn bản. PDF scan/ảnh chưa hỗ trợ OCR.' } });
    const fallbackTitle = path.basename(originalName, extension).replace(/[_-]+/g, ' ').trim();
    const title = (requestedTitle || fallbackTitle || 'Tài liệu tải lên').slice(0, 200);
    const id = await db.createKnowledgeDocument(req.user.business_id, {
      title, source_type: 'file', original_filename: originalName,
      mime_type: req.file.mimetype || 'application/octet-stream', extracted_text: extracted, created_by: req.user.id,
    });
    res.status(201).json({ source: (await db.knowledgeDocuments(req.user.business_id)).find(item => item.id === id) });
  } catch (error) {
    log('warn', 'knowledge file extraction failed', { error: error.message });
    res.status(422).json({ error: { message: 'Không đọc được nội dung file. Kiểm tra định dạng hoặc thử file khác.' } });
  }
});

app.delete('/api/v1/knowledge/:id', auth.requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isSafeInteger(id) || id <= 0) return res.status(400).json({ error: { message: 'Mã tài liệu không hợp lệ.' } });
  try {
    const deleted = await db.deleteKnowledgeDocument(req.user.business_id, id);
    if (!deleted) return res.status(404).json({ error: { message: 'Không tìm thấy tài liệu.' } });
    res.json({ ok: true });
  } catch (error) {
    log('error', 'knowledge delete failed', { error: error.message });
    res.status(500).json({ error: { message: 'Không xóa được tài liệu.' } });
  }
});
const advisorRequestTimes = new Map();

app.post('/api/v1/advisor/chat', auth.requireRole(['admin', 'manager']), async (req, res) => {
  const now = Date.now();
  const requestKey = req.ip || 'unknown';
  const recent = (advisorRequestTimes.get(requestKey) || []).filter(time => now - time < 60_000);
  if (recent.length >= 12) return res.status(429).json({ error: { code: 'ADVISOR_RATE_LIMIT', message: 'Bản demo giới hạn 12 câu hỏi mỗi phút. Chờ một chút rồi thử lại.' } });
  recent.push(now);
  advisorRequestTimes.set(requestKey, recent);
  if (advisorRequestTimes.size > 1000) {
    for (const [key, times] of advisorRequestTimes) {
      if (!times.length || now - times[times.length - 1] > 60_000) advisorRequestTimes.delete(key);
    }
  }

  const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
  if (!question || question.length > 1000) {
    return res.status(400).json({ error: { code: 'INVALID_QUESTION', message: 'Câu hỏi cần có từ 1 đến 1000 ký tự.' } });
  }
  const rawHistory = Array.isArray(req.body?.history) ? req.body.history.slice(-6) : [];
  const history = rawHistory
    .filter(item => item && (item.role === 'user' || item.role === 'model') && typeof item.text === 'string')
    .map(item => ({ role: item.role, text: item.text.slice(0, 1000) }));

  let liveContext = { device_id: DEVICE_ID, data_status: 'Chưa kết nối cơ sở dữ liệu cảm biến.' };
  try {
    const [readings, weather, alerts] = await Promise.all([
      db.latest(DEVICE_ID),
      db.latestExternalWeather(),
      db.alerts(DEVICE_ID),
    ]);
    liveContext = {
      device_id: DEVICE_ID,
      sensor_readings: readings.map(row => ({
        temperature_c: row.temperature_c,
        humidity_percent: row.humidity_percent,
        wind_speed_mps: row.wind_speed_mps,
        recorded_at: row.recorded_at,
      })),
      weather: weather ? {
        provider: weather.provider,
        location: weather.location_label,
        wind_speed_mps: weather.wind_speed_mps,
        wind_direction: weather.wind_dir,
        cloud_cover_percent: weather.cloud_cover_percent,
        recorded_at: weather.recorded_at,
      } : null,
      active_alerts: alerts.filter(item => item.status === 'active').slice(0, 10).map(item => ({
        message: item.message, source: item.source, triggered_at: item.triggered_at,
      })),
      data_status: 'Hồ sơ khu/ao lấy từ doanh nghiệp đang đăng nhập; số đo thực tế chỉ xuất hiện khi thiết bị/API đã gửi dữ liệu.',
    };
  } catch (error) {
    log('warn', 'advisor context unavailable; continuing with demo profile only', { error: error.message });
  }

  try {
    const [farmProfile, knowledgeDocuments] = await Promise.all([
      db.getBusinessProfile(req.user.business_id),
      db.knowledgeText(req.user.business_id),
    ]);
    const result = await advisor.askGemini({ question, history, liveContext, farmProfile, knowledgeDocuments });
    res.json({
      answer: result.answer,
      model: result.model,
      demo: true,
      context_sources: [
        ('Hồ sơ doanh nghiệp: ' + (farmProfile?.name || 'chưa có')),
        'Số đo cảm biến/API hiện có (nếu đã kết nối)',
        ...result.guides.flatMap(guide => [guide.title, ...(guide.sources || []).map(source => source.url ? source.title + ': ' + source.url : source.title)]),
      ],
    });
  } catch (error) {
    const status = error.code === 'GEMINI_NOT_CONFIGURED' ? 503
      : error.code === 'GEMINI_QUOTA' ? 429
        : error.code === 'GEMINI_UNAVAILABLE' ? 503 : 502;
    if (error.code !== 'GEMINI_NOT_CONFIGURED') {
      log('warn', 'advisor generation failed', { code: error.code, status: error.status || null });
    }
    res.status(status).json({ error: { code: error.code || 'ADVISOR_FAILED', message: error.message } });
  }
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024 });
const mqttClient = mqtt.connect(MQTT_URL, {
  clientId: `iot-backend-${crypto.randomUUID().slice(0, 8)}`,
  username: process.env.MQTT_USERNAME || undefined,
  password: process.env.MQTT_PASSWORD || undefined,
  reconnectPeriod: 2000,
  connectTimeout: 10_000,
});
const ruleEngine = new RuleEngine();
const deviceStates = new Map();

function log(level, message, meta = {}) {
  const entry = { time: new Date().toISOString(), level, message, ...meta };
  console[level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'log'](JSON.stringify(entry));
}
function broadcast(event) {
  const payload = JSON.stringify(event);
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) client.send(payload);
  }
}
function publishCommand(command) {
  return new Promise((resolve, reject) => {
    mqttClient.publish(CONTROL_TOPIC, JSON.stringify(command), { qos: 1 }, err => err ? reject(err) : resolve());
  });
}
function publishWeatherToDevice(sample) {
  if (!mqttClient.connected) return;
  mqttClient.publish(WEATHER_DEVICE_TOPIC, JSON.stringify(sample), { qos: 1, retain: true }, err => {
    if (err) log('warn', 'WeatherAPI sample could not be sent to device', { error: err.message });
  });
}
function validDeviceId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id);
}
function parseTimestamp(value) {
  if (value === undefined || value === null || value === '') return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}
function decodeReading(topic, payload) {
  const topicParts = topic.split('/');
  const sensor = topicParts[1];
  const field = SENSOR_FIELDS[sensor];
  if (!field) return null;

  let body;
  try { body = JSON.parse(payload.toString()); }
  catch {
    const scalar = Number(payload.toString());
    if (!Number.isFinite(scalar)) return null;
    body = { value: scalar };
  }
  const value = typeof body === 'number' ? body : body.value;
  const deviceId = body.device_id || DEVICE_ID;
  if (!validDeviceId(deviceId) || typeof value !== 'number' || !Number.isFinite(value)) return null;
  const [min, max] = SENSOR_RANGES[field];
  if (value < min || value > max) return null;
  const sampleTimestamp = body.sampled_at_utc ?? body.timestamp;
  const recordedAt = sampleTimestamp === undefined ? new Date() : parseTimestamp(sampleTimestamp);
  if (!recordedAt) return null;
  return {
    deviceId, field, value, recordedAt, receivedAt: new Date(), sampleTimestampProvided: sampleTimestamp !== undefined,
    messageId: typeof body.message_id === 'string' ? body.message_id.slice(0, 100) : null,
  };
}

app.get('/health/live', (_req, res) => res.json({ status: 'ok' }));
app.get('/health/ready', async (_req, res) => {
  try {
    await db.ping();
    if (!mqttClient.connected) return res.status(503).json({ status: 'not_ready', mqtt: false, mysql: true });
    res.json({ status: 'ready', mqtt: true, mysql: true });
  } catch {
    res.status(503).json({ status: 'not_ready', mqtt: mqttClient.connected, mysql: false });
  }
});
app.get('/api/v1/readings/latest', async (req, res) => {
  const deviceId = req.query.device_id || DEVICE_ID;
  if (!validDeviceId(deviceId)) return res.status(400).json({ error: 'invalid device_id' });
  try { res.json(await db.latest(deviceId)); }
  catch (e) { log('error', 'latest query failed', { error: e.message }); res.status(500).json({ error: 'database error' }); }
});
app.get('/api/v1/weather/latest', async (_req, res) => {
  try {
    const reading = await db.latestExternalWeather();
    const ageMs = reading ? Math.max(0, Date.now() - new Date(reading.recorded_at).getTime()) : null;
    res.json({ source: 'weatherapi.com', configured: Boolean(WEATHER_API_KEY && WEATHER_LOCATION), status: !reading ? 'unavailable' : ageMs > WEATHER_MAX_AGE_MS ? 'stale' : 'current', max_age_ms: WEATHER_MAX_AGE_MS, age_ms: ageMs, reading });
  } catch (e) { log('error', 'external weather query failed', { error: e.message }); res.status(500).json({ error: 'database error' }); }
});
app.get('/api/v1/weather/history', async (req, res) => {
  const to = parseTimestamp(req.query.to) || new Date();
  const from = parseTimestamp(req.query.from) || new Date(to.getTime() - 24 * 60 * 60 * 1000);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 500, 1), 12000);
  if (from > to) return res.status(400).json({ error: 'invalid query parameters' });
  try { res.json(await db.externalWeatherHistory({ from, to, limit })); }
  catch (e) { log('error', 'external weather history query failed', { error: e.message }); res.status(500).json({ error: 'database error' }); }
});
app.get('/api/v1/readings', async (req, res) => {
  const deviceId = req.query.device_id || DEVICE_ID;
  const to = parseTimestamp(req.query.to) || new Date();
  const from = parseTimestamp(req.query.from) || new Date(to.getTime() - 60 * 60 * 1000);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 500, 1), 12000);
  if (!validDeviceId(deviceId) || from > to) return res.status(400).json({ error: 'invalid query parameters' });
  try { res.json(await db.history({ deviceId, from, to, limit })); }
  catch (e) { log('error', 'history query failed', { error: e.message }); res.status(500).json({ error: 'database error' }); }
});
app.get('/api/v1/devices', async (_req, res) => {
  try { res.json(await db.devices()); }
  catch (e) { log('error', 'devices query failed', { error: e.message }); res.status(500).json({ error: 'database error' }); }
});
app.get('/api/v1/alerts', async (req, res) => {
  const id = req.query.device_id || DEVICE_ID;
  if (id && !validDeviceId(id)) return res.status(400).json({ error: 'invalid device_id' });
  try { res.json(await db.alerts(id)); }
  catch (e) { log('error', 'alerts query failed', { error: e.message }); res.status(500).json({ error: 'database error' }); }
});

// Backward-compatible endpoints for the prototype dashboard.
app.get('/api/latest', async (_req, res) => {
  try { res.json(await db.latest(DEVICE_ID)); }
  catch { res.status(500).json({ error: 'database error' }); }
});
app.get('/api/history', async (req, res) => {
  const sensor = String(req.query.sensor || '');
  const field = SENSOR_FIELDS[sensor];
  if (!field) return res.status(400).json({ error: 'unsupported sensor' });
  const requestedFrom = req.query.from ? parseTimestamp(req.query.from) : null;
  const requestedTo = req.query.to ? parseTimestamp(req.query.to) : null;
  if ((req.query.from && !requestedFrom) || (req.query.to && !requestedTo)) return res.status(400).json({ error: 'invalid query parameters' });
  const to = requestedTo || new Date();
  const from = requestedFrom || new Date(Date.now() - Math.min(Math.max(parseInt(req.query.minutes, 10) || 60, 1), 10080) * 60000);
  if (from > to || to.getTime() - from.getTime() > 7 * 24 * 60 * 60 * 1000) return res.status(400).json({ error: 'history range must be within 7 days' });
  try {
    const rows = await db.history({ deviceId: DEVICE_ID, from, to, limit: Math.min(Math.max(parseInt(req.query.limit, 10) || 12000, 1), 12000) });
    res.json(rows.filter(r => r[field] !== null).map(r => ({ ts: new Date(r.recorded_at).getTime(), value: Number(r[field]) })));
  } catch { res.status(500).json({ error: 'database error' }); }
});

wss.on('connection', async (socket, request) => {
  const session = auth.getSessionFromRequest(request);
  if (!session) { socket.close(1008, 'Authentication required'); return; }
  try {
    const [latest, devices, alerts, externalWeather] = await Promise.all([db.latest(DEVICE_ID), db.devices(), db.alerts(DEVICE_ID), db.latestExternalWeather()]);
    const compatibilityRows = latest.flatMap(row => Object.entries(SENSOR_FIELDS)
      .filter(([, field]) => row[field] !== null && row[field] !== undefined)
      .map(([sensor, field]) => ({ sensor, value: Number(row[field]), ts: new Date(row.recorded_at).getTime() })));
    const mainDevice = devices.find(device => device.device_id === DEVICE_ID);
    socket.send(JSON.stringify({ type: 'snapshot', device_id: DEVICE_ID, device: DEVICE_ID,
      status: mainDevice?.status || deviceStates.get(DEVICE_ID) || 'unknown', latest: compatibilityRows, devices, alerts,
      external_weather: externalWeather ? { ...externalWeather, freshness: Date.now() - new Date(externalWeather.recorded_at).getTime() > WEATHER_MAX_AGE_MS ? 'stale' : 'current' } : null }));
  } catch (e) {
    log('warn', 'websocket snapshot unavailable', { error: e.message });
  }
  socket.on('message', async raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    // UI may request a safe all-off command; arbitrary MQTT topics are never accepted.
    if (session.user.role === 'admin' && msg.type === 'command' && (msg.alert === true || msg.alert === false || msg.relay === 'on' || msg.relay === 'off')) {
      try {
        const turnOn = msg.alert === true || msg.relay === 'on';
        if (!turnOn) await ruleEngine.acknowledge(DEVICE_ID, publishCommand, db, broadcast);
        else await publishCommand({ command_id: crypto.randomUUID(), device_id: DEVICE_ID, alert: true, led: true, buzzer: true,
          reason: 'dashboard_manual_command', oled_message: 'KIEM TRA CANH BAO', alert_message: 'Kiểm tra còi và đèn từ dashboard' });
      } catch (e) { log('error', 'manual command publish failed', { error: e.message }); }
    }
  });
});

mqttClient.on('connect', () => {
  log('info', 'connected to MQTT broker', { url: MQTT_URL });
  mqttClient.subscribe(TOPICS, { qos: Number(process.env.MQTT_QOS) === 0 ? 0 : 1 }, err => {
    if (err) log('error', 'MQTT subscribe failed', { error: err.message });
    else {
      log('info', 'subscribed to topics', { topics: TOPICS });
      db.latestExternalWeather().then(latest => {
        const ageMs = latest ? Date.now() - new Date(latest.recorded_at).getTime() : Infinity;
        publishWeatherToDevice(latest ? { device_id: DEVICE_ID, freshness: ageMs > WEATHER_MAX_AGE_MS ? 'stale' : 'current',
          wind_speed_mps: Number(latest.wind_speed_mps), cloud_cover_percent: latest.cloud_cover_percent,
          wind_degree: Number(latest.wind_degree), wind_dir: latest.wind_dir,
          recorded_at: new Date(latest.recorded_at).toISOString() } : { device_id: DEVICE_ID, freshness: 'unavailable' });
      }).catch(e => log('warn', 'Could not restore OLED wind sample', { error: e.message }));
    }
  });
});
mqttClient.on('reconnect', () => log('warn', 'reconnecting to MQTT broker'));
mqttClient.on('error', err => log('error', 'MQTT error', { error: err.message }));

let weatherPollTimer;
let weatherPollRunning = false;
let nchmfPollTimer;
let nchmfPollRunning = false;
async function pollWeatherApi() {
  if (!WEATHER_API_KEY || !WEATHER_LOCATION || weatherPollRunning) return;
  weatherPollRunning = true;
  try {
    const configuredRetries = Number(process.env.WEATHER_API_RETRIES);
    const reading = await weatherApi.fetchCurrent({ apiKey: WEATHER_API_KEY, location: WEATHER_LOCATION, maxAgeMs: WEATHER_MAX_AGE_MS,
      timeoutMs: Number(process.env.WEATHER_API_TIMEOUT_MS) || 8000,
      retries: Math.min(5, Math.max(0, Number.isFinite(configuredRetries) ? configuredRetries : 2)) });
    await db.saveExternalWeather(reading);
    await ruleEngine.evaluate(DEVICE_ID, 'cloud_cover_percent', reading.cloudCoverPercent, publishCommand, db, broadcast);
    await ruleEngine.evaluate(DEVICE_ID, 'wind_speed_mps', reading.windSpeedMps, publishCommand, db, broadcast);
    publishWeatherToDevice({ device_id: DEVICE_ID, freshness: 'current', wind_speed_mps: reading.windSpeedMps,
      cloud_cover_percent: reading.cloudCoverPercent,
      wind_degree: reading.windDegree, wind_dir: reading.windDir, recorded_at: reading.recordedAt.toISOString() });
    broadcast({ type: 'weather.external.updated', source: 'weatherapi.com', location: reading.location,
      wind_speed_mps: reading.windSpeedMps, cloud_cover_percent: reading.cloudCoverPercent,
      wind_degree: reading.windDegree, wind_dir: reading.windDir,
      gust_mps: reading.gustMps, recorded_at: reading.recordedAt.toISOString(), received_at: reading.receivedAt.toISOString(), freshness: 'current' });
  } catch (e) {
    // Never log request URLs or response bodies; the URL contains the API key.
    log('warn', 'WeatherAPI poll failed; retaining previous sample as potentially stale', { reason: e.message });
    try {
      const latest = await db.latestExternalWeather();
      const ageMs = latest ? Date.now() - new Date(latest.recorded_at).getTime() : Infinity;
      publishWeatherToDevice(latest ? { device_id: DEVICE_ID, freshness: ageMs > WEATHER_MAX_AGE_MS ? 'stale' : 'current',
        wind_speed_mps: Number(latest.wind_speed_mps), cloud_cover_percent: latest.cloud_cover_percent,
        wind_degree: Number(latest.wind_degree), wind_dir: latest.wind_dir,
        recorded_at: new Date(latest.recorded_at).toISOString() } : { device_id: DEVICE_ID, freshness: 'unavailable' });
    } catch (dbError) {
      log('warn', 'Could not determine freshness of OLED wind sample', { error: dbError.message });
    }
  } finally { weatherPollRunning = false; }
}

async function pollNchmfWarnings() {
  if (nchmfPollRunning) return;
  nchmfPollRunning = true;
  try {
    const warnings = await nchmf.fetchRecentWarnings({
      timeoutMs: Number(process.env.NCHMF_TIMEOUT_MS) || 8000,
      maxAgeMs: Number(process.env.NCHMF_MAX_AGE_MS) || 24 * 60 * 60 * 1000,
    });
    const known = new Set((await db.alerts(DEVICE_ID)).map(alert => alert.source_id).filter(Boolean));
    for (const warning of warnings) {
      const sourceId = crypto.createHash('sha256').update(warning.guid).digest('hex');
      if (known.has(sourceId)) continue;
      const commandId = crypto.randomUUID();
      const ruleCode = `nchmf_${sourceId.slice(0, 24)}`;
      const oledMessage = warning.title.replace(/[Đđ]/g, char => char === 'Đ' ? 'D' : 'd')
        .normalize('NFD').replace(/\p{Diacritic}/gu, '').replace(/[^A-Za-z0-9 ]/g, ' ')
        .replace(/\s+/g, ' ').trim().toUpperCase().slice(0, 21);
      const inserted = await db.createAlert({ deviceId: DEVICE_ID, ruleCode,
        message: warning.title.slice(0, 255), commandId, source: 'nchmf', sourceId,
        sourceUrl: warning.link.slice(0, 500), oledMessage });
      if (!inserted) continue;
      await publishCommand({ command_id: commandId, device_id: DEVICE_ID, alert: true,
        led: true, buzzer: true, reason: 'official_weather_warning',
        alert_message: warning.title, oled_message: oledMessage });
      ruleEngine.restoreActive([{ device_id: DEVICE_ID, rule_code: ruleCode, status: 'active' }]);
      broadcast({ type: 'alert.triggered', device_id: DEVICE_ID, rule_code: ruleCode,
        message: warning.title, source: 'nchmf', source_url: warning.link,
        oled_message: oledMessage,
        published_at: warning.publishedAt.toISOString(), command_id: commandId });
    }
    log('info', 'NCHMF RSS poll completed', { matching_bulletins: warnings.length });
  } catch (error) {
    log('warn', 'Official NCHMF RSS poll failed', { reason: error.message });
  } finally { nchmfPollRunning = false; }
}

mqttClient.on('message', async (topic, payload) => {
  try {
    if (topic === 'device/status') {
      let status;
      try { status = JSON.parse(payload.toString()); }
      catch { status = { state: payload.toString() }; }
      const deviceId = status.device_id || DEVICE_ID;
      if (!validDeviceId(deviceId)) return;
      const state = status.state === 'offline' ? 'offline' : 'online';
      await db.updateDevice(deviceId, state, new Date());
      deviceStates.set(deviceId, state);
      broadcast({ type: 'device.status_changed', device_id: deviceId, status: state, led: status.led, buzzer: status.buzzer, command_id: status.command_id || null });
      broadcast({ type: 'status', device: deviceId, status: state });
      if (state === 'online' && !status.command_id) {
        const activeAlerts = (await db.alerts(deviceId)).filter(alert => alert.status === 'active');
        if (activeAlerts.length) {
          const active = activeAlerts[0];
          await publishCommand({ command_id: crypto.randomUUID(), device_id: deviceId, alert: true, led: true, buzzer: true,
            reason: active.rule_code, alert_field: active.alert_field, comparison_operator: active.comparison_operator,
            measured_value: active.measured_value, threshold_value: active.threshold_value, unit: active.unit,
            alert_message: active.message, oled_message: active.oled_message || 'CANH BAO' });
        }
      }
      return;
    }

    const reading = decodeReading(topic, payload);
    if (!reading) {
      log('warn', 'rejected invalid MQTT reading', { topic, payload: payload.toString().slice(0, 200) });
      return;
    }
    const row = {
      deviceId: reading.deviceId,
      temperature_c: reading.field === 'temperature_c' ? reading.value : null,
      humidity_percent: reading.field === 'humidity_percent' ? reading.value : null,
      wind_speed_mps: reading.field === 'wind_speed_mps' ? reading.value : null,
      recordedAt: reading.recordedAt, receivedAt: reading.receivedAt, messageId: reading.messageId,
    };
    const databaseSaveStartedAt = process.hrtime.bigint();
    await db.saveReading(row);
    const databaseSaveMs = Number(process.hrtime.bigint() - databaseSaveStartedAt) / 1e6;
    const ruleEvaluationStartedAt = process.hrtime.bigint();
    await ruleEngine.evaluate(reading.deviceId, reading.field, reading.value, publishCommand, db, broadcast);
    const ruleEvaluationMs = Number(process.hrtime.bigint() - ruleEvaluationStartedAt) / 1e6;
    const sampledAtUtc = reading.sampleTimestampProvided ? reading.recordedAt.toISOString() : null;
    broadcast({ type: 'reading.created', device_id: reading.deviceId, sensor: reading.field, value: reading.value, unit: reading.field === 'temperature_c' ? '°C' : reading.field === 'humidity_percent' ? '%' : 'm/s', message_id: reading.messageId, recorded_at: reading.recordedAt.toISOString(), sampled_at_utc: sampledAtUtc, received_at: reading.receivedAt.toISOString() });
    // Temporary compatibility event for the original prototype dashboard.
    const legacySensor = Object.keys(SENSOR_FIELDS).find(key => SENSOR_FIELDS[key] === reading.field);
    const broadcastedAtUtc = new Date().toISOString();
    broadcast({ type: 'reading', device: reading.deviceId, sensor: legacySensor, value: reading.value, message_id: reading.messageId, sampled_at_utc: sampledAtUtc, received_at: reading.receivedAt.toISOString(), broadcasted_at_utc: broadcastedAtUtc, database_save_ms: databaseSaveMs, rule_evaluation_ms: ruleEvaluationMs, ts: reading.receivedAt.getTime() });
  } catch (e) {
    log('error', 'MQTT message processing failed', { topic, error: e.message });
  }
});

async function shutdown(signal) {
  log('info', 'shutting down', { signal });
  if (weatherPollTimer) clearInterval(weatherPollTimer);
  if (nchmfPollTimer) clearInterval(nchmfPollTimer);
  mqttClient.end(true);
  wss.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}

(async () => {
  try {
    await db.init();
    const admin = await db.findUserByUsername(process.env.DEMO_ADMIN_USERNAME || 'owner');
    if (admin) ruleEngine.setThresholds(await db.alertThresholds(admin.business_id, configuredRules()));
    ruleEngine.restoreActive(await db.alerts(DEVICE_ID));
    server.listen(PORT, '0.0.0.0', () => log('info', 'HTTP server listening', { port: PORT }));
    if (WEATHER_API_KEY && WEATHER_LOCATION) {
      pollWeatherApi();
      weatherPollTimer = setInterval(pollWeatherApi, WEATHER_POLL_INTERVAL_MS);
      log('info', 'WeatherAPI polling enabled', { interval_ms: WEATHER_POLL_INTERVAL_MS, max_age_ms: WEATHER_MAX_AGE_MS });
    } else {
      log('info', 'WeatherAPI polling disabled; configure WEATHER_API_KEY and WEATHER_LOCATION');
    }
    pollNchmfWarnings();
    nchmfPollTimer = setInterval(pollNchmfWarnings, NCHMF_POLL_INTERVAL_MS);
    log('info', 'NCHMF RSS warning polling enabled', { interval_ms: NCHMF_POLL_INTERVAL_MS,
      source: 'https://nchmf.gov.vn/kttvsite/vi-VN/1/homerss.html' });
  } catch (e) {
    log('error', 'startup failed: MySQL unavailable', { error: e.message });
    process.exit(1);
  }
})();
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
