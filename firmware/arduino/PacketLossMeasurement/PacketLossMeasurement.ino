#include <Arduino.h>
#include <WiFi.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <DHT.h>
#include <esp_system.h>
#include "../IoTWeatherStation/secrets.h"

constexpr char DEVICE_ID[] = "ESP32_PACKET_LOSS_DEMO";
constexpr uint8_t DHT_PIN = 18;
constexpr uint8_t DHT_TYPE = DHT11;
constexpr uint32_t SAMPLE_INTERVAL_MS = 10000;
constexpr uint32_t TEST_DURATION_MS = 300000;
constexpr uint16_t EXPECTED_SAMPLES_PER_SENSOR =
    static_cast<uint16_t>(TEST_DURATION_MS / SAMPLE_INTERVAL_MS + 1);
constexpr uint32_t WIFI_RETRY_INTERVAL_MS = 10000;
constexpr uint32_t WIFI_CONNECT_TIMEOUT_MS = 20000;
constexpr uint32_t MQTT_RETRY_INTERVAL_MS = 5000;

constexpr char TEMPERATURE_TOPIC[] = "sensor/temperature";
constexpr char HUMIDITY_TOPIC[] = "sensor/humidity";

WiFiClient network;
PubSubClient mqtt(network);
DHT dht(DHT_PIN, DHT_TYPE);

uint32_t nextWifiAttemptAt = 0;
uint32_t wifiAttemptStartedAt = 0;
uint32_t nextMqttAttemptAt = 0;
uint32_t testStartedAt = 0;
uint16_t cyclesScheduled = 0;
bool wifiAttemptInProgress = false;
bool testStarted = false;
bool testCompleted = false;
char bootId[9] = {};
char runId[64] = {};

void connectWifiIfDue(uint32_t now) {
  if (WiFi.status() == WL_CONNECTED) {
    wifiAttemptInProgress = false;
    return;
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
  char mqttClientId[48];
  snprintf(mqttClientId, sizeof(mqttClientId), "%s-%s", DEVICE_ID, bootId);
  const bool connected = MQTT_USERNAME[0] != '\0'
      ? mqtt.connect(mqttClientId, MQTT_USERNAME, MQTT_PASSWORD)
      : mqtt.connect(mqttClientId);
  if (connected) Serial.printf("[mqtt] connected to %s:%u\n", MQTT_HOST,
                               static_cast<unsigned>(MQTT_PORT));
  else Serial.printf("[mqtt] connect failed state=%d\n", mqtt.state());
}

bool publishReading(const char *topic, const char *sensor, float value,
                    const char *unit, uint16_t sequence) {
  if (!mqtt.connected()) {
    Serial.printf("[packet_loss] not sent; sensor=%s sequence=%u reason=mqtt_disconnected\n",
                  sensor, static_cast<unsigned>(sequence));
    return false;
  }

  JsonDocument doc;
  doc["device_id"] = DEVICE_ID;
  doc["run_id"] = runId;
  doc["sensor"] = sensor;
  doc["sensor_sequence"] = sequence;
  doc["expected_packets_per_sensor"] = EXPECTED_SAMPLES_PER_SENSOR;
  doc["test_duration_ms"] = TEST_DURATION_MS;
  doc["sample_interval_ms"] = SAMPLE_INTERVAL_MS;
  doc["sampled_uptime_ms"] = millis();
  doc["value"] = value;
  doc["unit"] = unit;

  char messageId[112];
  snprintf(messageId, sizeof(messageId), "%s-%s-%s-%u", DEVICE_ID, bootId, sensor,
           static_cast<unsigned>(sequence));
  doc["message_id"] = messageId;

  char payload[384];
  const size_t payloadSize = serializeJson(doc, payload, sizeof(payload));
  if (payloadSize == 0 || payloadSize >= sizeof(payload)) {
    Serial.printf("[packet_loss] JSON serialization failed; sensor=%s sequence=%u\n",
                  sensor, static_cast<unsigned>(sequence));
    return false;
  }

  const bool acceptedByClient = mqtt.publish(topic, payload, false);
  Serial.printf("[packet_loss] sensor=%s sequence=%u publish_call=%s qos=0\n",
                sensor, static_cast<unsigned>(sequence),
                acceptedByClient ? "accepted" : "failed");
  return acceptedByClient;
}

void sampleAndPublish(uint16_t sequence) {
  const float humidity = dht.readHumidity();
  const float temperature = dht.readTemperature();

  if (isfinite(temperature) && temperature >= -50.0f && temperature <= 100.0f) {
    publishReading(TEMPERATURE_TOPIC, "temperature", temperature, "C", sequence);
  } else {
    Serial.printf("[sensor] invalid temperature; scheduled sequence=%u\n",
                  static_cast<unsigned>(sequence));
  }

  if (isfinite(humidity) && humidity >= 0.0f && humidity <= 100.0f) {
    publishReading(HUMIDITY_TOPIC, "humidity", humidity, "%", sequence);
  } else {
    Serial.printf("[sensor] invalid humidity; scheduled sequence=%u\n",
                  static_cast<unsigned>(sequence));
  }
}

void setup() {
  Serial.begin(115200);
  dht.begin();
  snprintf(bootId, sizeof(bootId), "%08lx", static_cast<unsigned long>(esp_random()));
  snprintf(runId, sizeof(runId), "%s-%s", DEVICE_ID, bootId);

  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(false);
  WiFi.setSleep(false);

  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setBufferSize(512);
  mqtt.setKeepAlive(30);

  Serial.printf("[boot] device=%s run_id=%s interval_ms=%lu duration_ms=%lu expected_per_sensor=%u\n",
                DEVICE_ID, runId, static_cast<unsigned long>(SAMPLE_INTERVAL_MS),
                static_cast<unsigned long>(TEST_DURATION_MS),
                static_cast<unsigned>(EXPECTED_SAMPLES_PER_SENSOR));
}

void loop() {
  uint32_t now = millis();
  connectWifiIfDue(now);
  connectMqttIfDue(now);
  if (mqtt.connected()) mqtt.loop();

  if (!testStarted && mqtt.connected()) {
    testStarted = true;
    testStartedAt = millis();
    Serial.printf("[packet_loss] test_started run_id=%s duration_ms=%lu expected_total=%u\n",
                  runId, static_cast<unsigned long>(TEST_DURATION_MS),
                  static_cast<unsigned>(EXPECTED_SAMPLES_PER_SENSOR * 2));
  }

  if (testStarted && !testCompleted) {
    now = millis();
    const uint32_t elapsed = static_cast<uint32_t>(now - testStartedAt);
    uint32_t dueCycle = elapsed / SAMPLE_INTERVAL_MS + 1;
    if (dueCycle > EXPECTED_SAMPLES_PER_SENSOR) dueCycle = EXPECTED_SAMPLES_PER_SENSOR;

    if (dueCycle > cyclesScheduled) {
      if (dueCycle > static_cast<uint32_t>(cyclesScheduled) + 1) {
        Serial.printf("[packet_loss] scheduler_missed_sequences=%lu\n",
                      static_cast<unsigned long>(dueCycle - cyclesScheduled - 1));
      }
      cyclesScheduled = static_cast<uint16_t>(dueCycle);
      sampleAndPublish(cyclesScheduled);
    }

    if (elapsed >= TEST_DURATION_MS && cyclesScheduled >= EXPECTED_SAMPLES_PER_SENSOR) {
      testCompleted = true;
      Serial.printf("[packet_loss] test_complete run_id=%s elapsed_ms=%lu expected_per_sensor=%u\n",
                    runId, static_cast<unsigned long>(elapsed),
                    static_cast<unsigned>(EXPECTED_SAMPLES_PER_SENSOR));
    }
  }

  yield();
}
