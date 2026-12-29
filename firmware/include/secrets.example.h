#pragma once

// Copy to secrets.h (gitignored) and enter local values. Do not commit secrets.h.
#define WIFI_SSID ""
#define WIFI_PASSWORD ""

// ESP32 needs the computer's LAN IP or a reachable DNS name, not 127.0.0.1,
// localhost, or Docker's internal service name "mosquitto".
#define MQTT_HOST ""
#define MQTT_PORT 1884
#define MQTT_USERNAME ""
#define MQTT_PASSWORD ""
