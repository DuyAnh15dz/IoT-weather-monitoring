#pragma once

#include <Arduino.h>

#if __has_include("secrets.h")
#include "secrets.h"
#else
#define WIFI_SSID ""
#define WIFI_PASSWORD ""
#define MQTT_HOST ""
#define MQTT_PORT 1884
#define MQTT_USERNAME ""
#define MQTT_PASSWORD ""
#endif

// Developer-confirmed pins. Verify the physical board and kit wiring before use.
constexpr uint8_t DHT_PIN = 18;
constexpr uint8_t LED_PIN = 26;
constexpr uint8_t BUZZER_PIN = 25;
constexpr uint8_t DHT_TYPE = DHT11;

constexpr char DEVICE_ID[] = "ESP32_01";
constexpr uint32_t SAMPLE_INTERVAL_MS = 60'000;
constexpr uint32_t WIFI_RETRY_INTERVAL_MS = 10'000;
constexpr uint32_t WIFI_CONNECT_TIMEOUT_MS = 20'000;
constexpr uint32_t MQTT_RETRY_INTERVAL_MS = 5'000;
constexpr uint32_t MAX_WIFI_RETRY_MS = 120'000;
constexpr uint32_t MAX_MQTT_RETRY_MS = 60'000;
constexpr uint32_t MQTT_KEEPALIVE_SECONDS = 30;
constexpr bool LED_ACTIVE_HIGH = true;
constexpr bool BUZZER_ACTIVE_HIGH = true; // Confirm buzzer module type/polarity/current.

// Configure these in the untracked firmware/include/secrets.h file before connecting.
