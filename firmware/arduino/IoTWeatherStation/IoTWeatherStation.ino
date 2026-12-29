#include <Arduino.h>
#include <WiFi.h>
#include <time.h>
#include <sys/time.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <DHT.h>
#include <Wire.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>

#include "config.h"

namespace {
constexpr char kTemperatureTopic[] = "sensor/temperature";
constexpr char kHumidityTopic[] = "sensor/humidity";
constexpr char kControlTopic[] = "device/control";
constexpr char kStatusTopic[] = "device/status";
constexpr char kWeatherTopic[] = "weather/current";
constexpr uint8_t kOledSdaPin = 21;
constexpr uint8_t kOledSclPin = 22;
constexpr uint8_t kOledAddress = 0x3C;
constexpr uint8_t kOledWidth = 128;
constexpr uint8_t kOledHeight = 64;

WiFiClient network;
PubSubClient mqtt(network);
DHT dht(DHT_PIN, DHT_TYPE);
Adafruit_SSD1306 display(kOledWidth, kOledHeight, &Wire, -1);

uint32_t lastSampleAt = 0;
uint32_t nextWifiAttemptAt = 0;
uint32_t nextMqttAttemptAt = 0;
uint32_t wifiRetryDelayMs = WIFI_RETRY_INTERVAL_MS;
uint32_t mqttRetryDelayMs = MQTT_RETRY_INTERVAL_MS;
uint32_t messageCounter = 0;
bool ledOn = false;
bool buzzerOn = false;
bool wifiConnectedLogged = false;
bool wifiAttemptInProgress = false;
bool ntpSyncRequested = false;
uint32_t wifiAttemptStartedAt = 0;
bool oledReady = false;
bool hasTemperature = false;
bool hasHumidity = false;
bool hasWind = false;
bool hasCloud = false;
float latestTemperature = NAN;
float latestHumidity = NAN;
float latestWindMps = NAN;
int latestWindDegree = 0;
uint8_t latestCloudCover = 0;
char latestWindDirection[9] = "--";
char lastCommandId[96] = {};
bool alertActive = false;
bool alertHasThreshold = false;
bool alertIsBelow = false;
char alertTitle[64] = "CANH BAO";
char alertField[32] = {};
char alertUnit[8] = {};
float alertThreshold = NAN;
float alertTriggerValue = NAN;

void updateDisplay() {
  if (!oledReady) return;
  display.clearDisplay();
  display.setTextColor(SSD1306_WHITE);
  display.setTextSize(1);
  if (alertActive) {
    display.setCursor(0, 0);
    display.println("!!! CANH BAO !!!");
    display.setCursor(0, 10);
    display.println(alertTitle);
    display.setCursor(0, 20);
    bool hasLiveValue = false;
    float liveValue = NAN;
    const char *shortName = "Value";
    if (strcmp(alertField, "temperature_c") == 0) { hasLiveValue = hasTemperature; liveValue = latestTemperature; shortName = "T"; }
    else if (strcmp(alertField, "humidity_percent") == 0) { hasLiveValue = hasHumidity; liveValue = latestHumidity; shortName = "H"; }
    else if (strcmp(alertField, "wind_speed_mps") == 0) { hasLiveValue = hasWind; liveValue = latestWindMps; shortName = "Wind"; }
    if (hasLiveValue) display.printf("Now %s: %.1f %s", shortName, liveValue, alertUnit);
    else if (isfinite(alertTriggerValue)) display.printf("At trigger: %.1f %s", alertTriggerValue, alertUnit);
    else display.print("Official bulletin");
    display.setCursor(0, 30);
    if (hasLiveValue && alertHasThreshold) {
      const float exceedance = alertIsBelow ? alertThreshold - liveValue : liveValue - alertThreshold;
      if (exceedance > 0.001f) display.printf("Beyond: %.1f %s", exceedance, alertUnit);
      else if (exceedance >= 0.0f) display.print("At the threshold");
      else display.print("Condition has cleared");
    } else if (!hasLiveValue && alertHasThreshold) {
      display.printf("Threshold: %s %.1f %s", alertIsBelow ? "<=" : ">=", alertThreshold, alertUnit);
    } else {
      display.print("Read bulletin on dashboard");
    }
    display.setCursor(0, 42);
    if (alertHasThreshold) display.printf("Limit %s %.1f %s", alertIsBelow ? "<=" : ">=", alertThreshold, alertUnit);
    else display.print("LED and buzzer latched");
    display.setCursor(0, 54);
    display.print("Confirm on dashboard");
    display.display();
    return;
  }
  display.setCursor(0, 0);
  display.println("IoT Weather ESP32");
  display.setCursor(0, 10);
  display.print("T:");
  if (hasTemperature) display.printf("%.1f C", latestTemperature); else display.print("-- C");
  display.print("  H:");
  if (hasHumidity) display.printf("%.0f%%", latestHumidity); else display.print("--%");
  display.setCursor(0, 21);
  display.print("Cloud: ");
  if (hasCloud) display.printf("%u%%", latestCloudCover); else display.print("--%");
  display.setCursor(0, 31);
  display.print("Wind: ");
  if (hasWind) display.printf("%.1f m/s", latestWindMps); else display.print("-- m/s");
  display.setCursor(0, 42);
  display.print("Dir: ");
  if (hasWind) display.printf("%s (%d)", latestWindDirection, latestWindDegree); else display.print("--");
  display.setCursor(0, 53);
  display.printf("Alert: %s", ledOn ? "ON" : "OFF");
  display.display();
}

uint8_t outputLevel(bool on, bool activeHigh) {
  return (on == activeHigh) ? HIGH : LOW;
}

void applyOutputs() {
  digitalWrite(LED_PIN, outputLevel(ledOn, LED_ACTIVE_HIGH));
  digitalWrite(BUZZER_PIN, outputLevel(buzzerOn, BUZZER_ACTIVE_HIGH));
}

void publishStatus(const char *state, const char *commandId = nullptr) {
  if (!mqtt.connected()) return;
  JsonDocument doc;
  doc["device_id"] = DEVICE_ID;
  doc["state"] = state;
  doc["led"] = ledOn;
  doc["buzzer"] = buzzerOn;
  if (commandId && commandId[0]) doc["command_id"] = commandId;
  char payload[256];
  const size_t size = serializeJson(doc, payload, sizeof(payload));
  if (size > 0) mqtt.publish(kStatusTopic, payload, true);
}

bool formatUtcTimestamp(char *output, size_t outputSize) {
  struct timeval now{};
  if (gettimeofday(&now, nullptr) != 0 || now.tv_sec < 1700000000) return false;
  struct tm utcTime{};
  if (gmtime_r(&now.tv_sec, &utcTime) == nullptr) return false;
  char wholeSeconds[24];
  if (strftime(wholeSeconds, sizeof(wholeSeconds), "%Y-%m-%dT%H:%M:%S", &utcTime) == 0) return false;
  snprintf(output, outputSize, "%s.%03ldZ", wholeSeconds, static_cast<long>(now.tv_usec / 1000));
  return true;
}

bool publishReading(const char *topic, double value, const char *unit, const char *sampledAtUtc) {
  if (!mqtt.connected()) return false;
  JsonDocument doc;
  doc["device_id"] = DEVICE_ID;
  doc["value"] = value;
  doc["unit"] = unit;
  doc["uptime_ms"] = millis();
  if (sampledAtUtc && sampledAtUtc[0]) doc["sampled_at_utc"] = sampledAtUtc;
  char messageId[64];
  snprintf(messageId, sizeof(messageId), "%s-%lu", DEVICE_ID,
           static_cast<unsigned long>(++messageCounter));
  doc["message_id"] = messageId;
  char payload[256];
  const size_t size = serializeJson(doc, payload, sizeof(payload));
  const bool published = size > 0 && mqtt.publish(topic, payload, false);
  if (published) Serial.printf("[sensor] published message_id=%s sampled_at_utc=%s\n", messageId,
                               sampledAtUtc && sampledAtUtc[0] ? sampledAtUtc : "unavailable");
  return published;
}

void handleCommand(char *payload, unsigned int length) {
  JsonDocument doc;
  if (deserializeJson(doc, payload, length)) return;
  const char *commandId = doc["command_id"] | "";
  const char *deviceId = doc["device_id"] | "";
  if (!commandId[0] || strcmp(deviceId, DEVICE_ID) != 0 ||
      !doc["led"].is<bool>() || !doc["buzzer"].is<bool>()) return;
  if (strcmp(commandId, lastCommandId) == 0) return;

  strlcpy(lastCommandId, commandId, sizeof(lastCommandId));
  ledOn = doc["led"].as<bool>();
  buzzerOn = doc["buzzer"].as<bool>();
  alertActive = doc["alert"] | (ledOn || buzzerOn);
  if (alertActive) {
    strlcpy(alertTitle, doc["oled_message"] | "CANH BAO", sizeof(alertTitle));
    strlcpy(alertField, doc["alert_field"] | "", sizeof(alertField));
    strlcpy(alertUnit, doc["unit"] | "", sizeof(alertUnit));
    const char *comparison = doc["comparison_operator"] | "above";
    alertIsBelow = strcmp(comparison, "below") == 0;
    alertHasThreshold = doc["threshold_value"].is<float>() || doc["threshold_value"].is<int>();
    alertThreshold = doc["threshold_value"] | NAN;
    alertTriggerValue = doc["measured_value"] | NAN;
  } else {
    alertTitle[0] = '\0'; alertField[0] = '\0'; alertUnit[0] = '\0';
    alertHasThreshold = false; alertThreshold = NAN; alertTriggerValue = NAN;
  }
  applyOutputs();
  publishStatus("online", commandId);
  updateDisplay();
}

void mqttCallback(char *topic, byte *payload, unsigned int length) {
  if (length >= 512) return;
  char message[512];
  memcpy(message, payload, length);
  message[length] = '\0';
  if (strcmp(topic, kControlTopic) == 0) {
    handleCommand(message, length);
  } else if (strcmp(topic, kWeatherTopic) == 0) {
    JsonDocument doc;
    if (deserializeJson(doc, message)) return;
    if (strcmp(doc["device_id"] | "", DEVICE_ID) != 0) return;
    const char *freshness = doc["freshness"] | "unavailable";
    hasWind = strcmp(freshness, "current") == 0 && doc["wind_speed_mps"].is<float>() && doc["wind_dir"].is<const char *>();
    hasCloud = strcmp(freshness, "current") == 0 && doc["cloud_cover_percent"].is<int>() &&
               doc["cloud_cover_percent"].as<int>() >= 0 && doc["cloud_cover_percent"].as<int>() <= 100;
    if (hasWind) {
      latestWindMps = doc["wind_speed_mps"].as<float>();
      latestWindDegree = doc["wind_degree"] | 0;
      strlcpy(latestWindDirection, doc["wind_dir"] | "--", sizeof(latestWindDirection));
    }
    if (hasCloud) latestCloudCover = doc["cloud_cover_percent"].as<uint8_t>();
    updateDisplay();
  }
}

void connectWifiIfDue(uint32_t now) {
  const wl_status_t wifiStatus = WiFi.status();
  if (wifiStatus == WL_CONNECTED) {
    if (!wifiConnectedLogged) {
      Serial.printf("[wifi] connected; ip=%s rssi=%d dBm\n", WiFi.localIP().toString().c_str(), WiFi.RSSI());
      wifiConnectedLogged = true;
    }
    if (!ntpSyncRequested) {
      configTime(0, 0, "pool.ntp.org", "time.windows.com");
      ntpSyncRequested = true;
      Serial.println("[time] UTC NTP synchronization requested");
    }
    wifiAttemptInProgress = false;
    wifiRetryDelayMs = WIFI_RETRY_INTERVAL_MS;
    return;
  }
  if (wifiConnectedLogged) {
    Serial.printf("[wifi] disconnected; status=%d\n", static_cast<int>(wifiStatus));
    wifiConnectedLogged = false;
    ntpSyncRequested = false;
  }
  if (wifiAttemptInProgress) {
    if (static_cast<uint32_t>(now - wifiAttemptStartedAt) < WIFI_CONNECT_TIMEOUT_MS) return;
    Serial.printf("[wifi] connection attempt timed out; status=%d\n", static_cast<int>(wifiStatus));
    WiFi.disconnect(false, false);
    wifiAttemptInProgress = false;
    nextWifiAttemptAt = now + wifiRetryDelayMs;
    wifiRetryDelayMs = min(wifiRetryDelayMs * 2, MAX_WIFI_RETRY_MS);
    return;
  }
  if (static_cast<int32_t>(now - nextWifiAttemptAt) < 0) return;
  Serial.printf("[wifi] starting one connection attempt (SSID hidden)\n");
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  wifiAttemptStartedAt = now;
  wifiAttemptInProgress = true;
}

void connectMqttIfDue(uint32_t now) {
  if (mqtt.connected()) {
    mqttRetryDelayMs = MQTT_RETRY_INTERVAL_MS;
    return;
  }
  if (WiFi.status() != WL_CONNECTED || static_cast<int32_t>(now - nextMqttAttemptAt) < 0) return;
  nextMqttAttemptAt = now + mqttRetryDelayMs;
  mqttRetryDelayMs = min(mqttRetryDelayMs * 2, MAX_MQTT_RETRY_MS);
  char willPayload[96];
  snprintf(willPayload, sizeof(willPayload), "{\"device_id\":\"%s\",\"state\":\"offline\"}", DEVICE_ID);
  const bool connected = MQTT_USERNAME[0]
      ? mqtt.connect(DEVICE_ID, MQTT_USERNAME, MQTT_PASSWORD, kStatusTopic, 1, true, willPayload)
      : mqtt.connect(DEVICE_ID, kStatusTopic, 1, true, willPayload);
  if (!connected) {
    Serial.printf("[mqtt] connect failed, state=%d\n", mqtt.state());
    return;
  }
  mqtt.subscribe(kControlTopic, 1);
  mqtt.subscribe(kWeatherTopic, 1);
  publishStatus("online");
  Serial.println("[mqtt] connected; subscribed to device/control");
}

void sampleAndPublish() {
  if (WiFi.status() != WL_CONNECTED || !mqtt.connected()) return;
  const float humidity = dht.readHumidity();
  char humiditySampledAt[32] = {};
  const bool humidityTimeValid = formatUtcTimestamp(humiditySampledAt, sizeof(humiditySampledAt));
  const float temperature = dht.readTemperature();
  char temperatureSampledAt[32] = {};
  const bool temperatureTimeValid = formatUtcTimestamp(temperatureSampledAt, sizeof(temperatureSampledAt));
  hasTemperature = isfinite(temperature) && temperature >= -50.0f && temperature <= 100.0f;
  hasHumidity = isfinite(humidity) && humidity >= 0.0f && humidity <= 100.0f;
  if (hasTemperature) latestTemperature = temperature;
  if (hasHumidity) latestHumidity = humidity;
  if (isfinite(temperature) && temperature >= -50.0f && temperature <= 100.0f) {
    publishReading(kTemperatureTopic, temperature, "C", temperatureTimeValid ? temperatureSampledAt : nullptr);
  } else {
    Serial.println("[sensor] DHT11 temperature read invalid; skipped");
  }
  if (isfinite(humidity) && humidity >= 0.0f && humidity <= 100.0f) {
    publishReading(kHumidityTopic, humidity, "%", humidityTimeValid ? humiditySampledAt : nullptr);
  } else {
    Serial.println("[sensor] DHT11 humidity read invalid; skipped");
  }
  updateDisplay();
}
}  // namespace

void setup() {
  Serial.begin(115200);
  pinMode(LED_PIN, OUTPUT);
  pinMode(BUZZER_PIN, OUTPUT);
  digitalWrite(LED_PIN, outputLevel(false, LED_ACTIVE_HIGH));
  digitalWrite(BUZZER_PIN, outputLevel(false, BUZZER_ACTIVE_HIGH));
  Wire.begin(kOledSdaPin, kOledSclPin);
  oledReady = display.begin(SSD1306_SWITCHCAPVCC, kOledAddress);
  if (!oledReady) Serial.println("[oled] SSD1306 not found at I2C 0x3C");
  else updateDisplay();
  dht.begin();
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(false); // Reconnect is managed by connectWifiIfDue; avoid overlapping WiFi.begin calls.
  WiFi.setSleep(false);
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setCallback(mqttCallback);
  mqtt.setBufferSize(512);
  mqtt.setKeepAlive(MQTT_KEEPALIVE_SECONDS);
  Serial.printf("[boot] device=%s sampling=60s; credentials omitted\n", DEVICE_ID);
}

void loop() {
  const uint32_t now = millis();
  connectWifiIfDue(now);
  connectMqttIfDue(now);
  if (mqtt.connected()) mqtt.loop();
  if (now - lastSampleAt >= SAMPLE_INTERVAL_MS) {
    lastSampleAt = now;
    sampleAndPublish();
  }
  yield();
}



