#include <Arduino.h>
#include <WiFi.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <DHT.h>
#include <esp_system.h>
#include <sys/time.h>
#include <time.h>
#include "../IoTWeatherStation/secrets.h"

// Reuse the ignored project secrets file, including the ESP32 publisher credentials.

constexpr char DEVICE_ID[] = "ESP32_LATENCY_DEMO";
constexpr uint8_t DHT_PIN = 18;
constexpr uint8_t DHT_TYPE = DHT11;
constexpr uint32_t SAMPLE_INTERVAL_MS = 10000;
constexpr uint32_t WIFI_RETRY_INTERVAL_MS = 10000;
constexpr uint32_t WIFI_CONNECT_TIMEOUT_MS = 20000;
constexpr uint32_t MQTT_RETRY_INTERVAL_MS = 5000;

constexpr char TEMPERATURE_TOPIC[] = "sensor/temperature";
constexpr char HUMIDITY_TOPIC[] = "sensor/humidity";
constexpr time_t MIN_VALID_EPOCH = 1700000000;

WiFiClient network;
PubSubClient mqtt(network);
DHT dht(DHT_PIN, DHT_TYPE);

uint32_t lastSampleAt = 0;
uint32_t nextWifiAttemptAt = 0;
uint32_t wifiAttemptStartedAt = 0;
uint32_t nextMqttAttemptAt = 0;
uint32_t messageCounter = 0;
bool wifiAttemptInProgress = false;
bool ntpSyncRequested = false;
bool wifiWasConnected = false;
char bootId[9] = {};

bool formatUtcTimestamp(char *output, size_t outputSize) {
  struct timeval now {};
  if (gettimeofday(&now, nullptr) != 0 || now.tv_sec < MIN_VALID_EPOCH) return false;

  struct tm utcTime {};
  if (gmtime_r(&now.tv_sec, &utcTime) == nullptr) return false;

  char wholeSeconds[24];
  if (strftime(wholeSeconds, sizeof(wholeSeconds), "%Y-%m-%dT%H:%M:%S", &utcTime) == 0) return false;

  const int written = snprintf(output, outputSize, "%s.%03ldZ", wholeSeconds,
                               static_cast<long>(now.tv_usec / 1000));
  return written > 0 && static_cast<size_t>(written) < outputSize;
}

bool publishReading(const char *topic, const char *sensor, double value,
                    const char *unit, const char *sampledAtUtc) {
  if (!mqtt.connected() || sampledAtUtc == nullptr || sampledAtUtc[0] == '\0') return false;

  JsonDocument doc;
  doc["device_id"] = DEVICE_ID;
  doc["sensor"] = sensor;
  doc["value"] = value;
  doc["unit"] = unit;
  doc["sampled_at_utc"] = sampledAtUtc;
  doc["uptime_ms"] = millis();

  char messageId[96];
  snprintf(messageId, sizeof(messageId), "%s-%s-%lu", DEVICE_ID, bootId,
           static_cast<unsigned long>(++messageCounter));
  doc["message_id"] = messageId;

  char payload[320];
  const size_t payloadSize = serializeJson(doc, payload, sizeof(payload));
  if (payloadSize == 0 || payloadSize >= sizeof(payload)) {
    Serial.println("[sensor] JSON serialization failed");
    return false;
  }

  const bool published = mqtt.publish(topic, payload, false);
  if (published) {
    Serial.printf("[sensor] published id=%s sensor=%s sampled_at_utc=%s\n",
                  messageId, sensor, sampledAtUtc);
  } else {
    Serial.printf("[sensor] MQTT publish failed id=%s sensor=%s\n", messageId, sensor);
  }
  return published;
}

void connectWifiIfDue(uint32_t now) {
  if (WiFi.status() == WL_CONNECTED) {
    wifiAttemptInProgress = false;
    if (!wifiWasConnected) {
      Serial.printf("[wifi] connected ip=%s\n", WiFi.localIP().toString().c_str());
      wifiWasConnected = true;
      ntpSyncRequested = false;
    }
    if (!ntpSyncRequested) {
      configTime(0, 0, MQTT_HOST);
      ntpSyncRequested = true;
      Serial.println("[clock] UTC synchronization requested from the local Windows host");
    }
    return;
  }

  if (wifiWasConnected) {
    Serial.println("[wifi] disconnected");
    wifiWasConnected = false;
    ntpSyncRequested = false;
  }

  if (wifiAttemptInProgress) {
    if (static_cast<uint32_t>(now - wifiAttemptStartedAt) < WIFI_CONNECT_TIMEOUT_MS) return;
    Serial.println("[wifi] connection attempt timed out");
    WiFi.disconnect(false, false);
    wifiAttemptInProgress = false;
    nextWifiAttemptAt = now + WIFI_RETRY_INTERVAL_MS;
    return;
  }

  if (static_cast<int32_t>(now - nextWifiAttemptAt) < 0) return;
  Serial.println("[wifi] starting connection attempt");
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  wifiAttemptStartedAt = now;
  wifiAttemptInProgress = true;
}

void connectMqttIfDue(uint32_t now) {
  if (mqtt.connected() || WiFi.status() != WL_CONNECTED) return;
  if (static_cast<int32_t>(now - nextMqttAttemptAt) < 0) return;

  nextMqttAttemptAt = now + MQTT_RETRY_INTERVAL_MS;
  const bool connected = MQTT_USERNAME[0] != '\0'
      ? mqtt.connect(DEVICE_ID, MQTT_USERNAME, MQTT_PASSWORD)
      : mqtt.connect(DEVICE_ID);
  if (connected) Serial.printf("[mqtt] connected to %s:%u\n", MQTT_HOST,
                               static_cast<unsigned>(MQTT_PORT));
  else Serial.printf("[mqtt] connect failed state=%d\n", mqtt.state());
}

void sampleAndPublish() {
  if (WiFi.status() != WL_CONNECTED || !mqtt.connected()) return;
  if (time(nullptr) < MIN_VALID_EPOCH) {
    Serial.println("[clock] NTP time not ready; skipping sample");
    return;
  }

  const float humidity = dht.readHumidity();
  char humiditySampledAt[32] = {};
  const bool humidityTimeValid = formatUtcTimestamp(humiditySampledAt, sizeof(humiditySampledAt));

  const float temperature = dht.readTemperature();
  char temperatureSampledAt[32] = {};
  const bool temperatureTimeValid = formatUtcTimestamp(temperatureSampledAt, sizeof(temperatureSampledAt));

  if (isfinite(temperature) && temperature >= -50.0f && temperature <= 100.0f &&
      temperatureTimeValid) {
    publishReading(TEMPERATURE_TOPIC, "temperature", temperature, "C", temperatureSampledAt);
  } else {
    Serial.println("[sensor] invalid temperature or timestamp; not publishing");
  }

  if (isfinite(humidity) && humidity >= 0.0f && humidity <= 100.0f &&
      humidityTimeValid) {
    publishReading(HUMIDITY_TOPIC, "humidity", humidity, "%", humiditySampledAt);
  } else {
    Serial.println("[sensor] invalid humidity or timestamp; not publishing");
  }
}

void setup() {
  Serial.begin(115200);
  dht.begin();
  snprintf(bootId, sizeof(bootId), "%08lx", static_cast<unsigned long>(esp_random()));

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(false);
  WiFi.setSleep(false);

  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setBufferSize(512);
  mqtt.setKeepAlive(30);

  Serial.printf("[boot] device=%s sample_interval_ms=%lu\n",
                DEVICE_ID, static_cast<unsigned long>(SAMPLE_INTERVAL_MS));
}

void loop() {
  const uint32_t now = millis();
  connectWifiIfDue(now);
  connectMqttIfDue(now);
  if (mqtt.connected()) mqtt.loop();

  if (static_cast<uint32_t>(now - lastSampleAt) >= SAMPLE_INTERVAL_MS) {
    lastSampleAt = now;
    sampleAndPublish();
  }
  yield();
}
