# ESP32 firmware (PlatformIO + Arduino)

This project reads DHT11 temperature/humidity every 60 seconds and sends them to the Node.js backend through MQTT. Wind speed/direction and cloud cover come from WeatherAPI.com through the backend; no LDR is used.

## Pins and data meanings

| Part | ESP32 pin | Published meaning |
|---|---:|---|
| DHT11 DATA | GPIO18 | `temperature` in °C and `humidity` in % |
| LED | GPIO26 | Alert indicator, latched per backend command |
| Buzzer | GPIO25 | Stays on while an alert is latched; dashboard acknowledgement turns it off |
| SSD1306 OLED I²C SDA | GPIO21 | 128×64 display; default address 0x3C |
| SSD1306 OLED I²C SCL | GPIO22 | 128×64 display; share GND with ESP32 |

OLED support assumes a 128×64 SSD1306 I²C module at 0x3C; install Adafruit SSD1306 and Adafruit GFX, connect VCC/GND/SDA/SCL to 3.3V/GND/GPIO21/GPIO22, and change the address in the sketch if the display uses 0x3D. Normally it shows DHT11 temperature/humidity and WeatherAPI wind/cloud values. During an alert it switches to an alert screen showing the alert type, live affected measurement, threshold, and distance beyond the threshold; confirm on the dashboard to return to the normal screen. Text uses unaccented Vietnamese/English labels because the built-in font does not include Vietnamese glyphs. `cloud` is cloud coverage percentage, not measured illuminance or lux. The device does not evaluate numeric thresholds; the backend owns alert decisions.

## Configure local credentials

Copy `include/secrets.example.h` to `include/secrets.h` and fill in Wi-Fi and MQTT settings locally. `secrets.h` is ignored by Git. Do not put credentials in the example file or commit the local file. Use a LAN-reachable MQTT host address for the ESP32; `localhost`, `127.0.0.1`, and Docker's internal name `mosquitto` are not reachable from the board.

The current Compose broker listens only on the computer's loopback interface and allows anonymous access for local development. The ESP32 cannot connect to it over Wi-Fi. Do not expose that anonymous listener to the LAN. Before live device operation, configure a LAN-reachable broker with authentication, topic ACLs, and preferably TLS, and use its host address/credentials in `secrets.h`.

## Build and upload with Arduino IDE

Open `firmware/arduino/IoTWeatherStation/IoTWeatherStation.ino` in Arduino IDE. In Boards Manager, install the Espressif ESP32 core; select **DOIT ESP32 DEVKIT V1** from the ESP32 board list. Install these libraries from Library Manager: **DHT sensor library** by Adafruit, **Adafruit Unified Sensor** by Adafruit, **PubSubClient** by Nick O'Leary, **ArduinoJson** by Benoit Blanchon, **Adafruit SSD1306**, and **Adafruit GFX Library**. Copy `firmware/arduino/IoTWeatherStation/secrets.example.h` to `firmware/arduino/IoTWeatherStation/secrets.h` and enter local Wi-Fi/MQTT values before upload. The local `secrets.h` is ignored by Git.

Choose the COM port shown for the connected board, click **Verify**, then **Upload**. Open Serial Monitor at **115200 baud**. GPIO assignments in this sketch match the ones selected for this device, but check module voltage/polarity and actuator driver wiring before connecting them.

The shared firmware source is also described by `platformio.ini`, but Arduino IDE is the primary workflow. PlatformIO build could not finish in this Windows environment because Windows rejected a deeply nested path while extracting an ESP32 framework package; source compilation did not start. No connected board was available for upload verification.

## MQTT contract

- Publishes JSON `{device_id, value, unit, uptime_ms, message_id, sampled_at_utc}` to `sensor/temperature` and `sensor/humidity` at a one-minute cadence while connected. The ESP32 requests UTC time from NTP after Wi-Fi connects and timestamps each reading after acquisition. If NTP time is not yet valid, it still publishes the sensor value but omits `sampled_at_utc`; that sample cannot be used for end-to-end latency measurement. A failed DHT reading is skipped; stale values are never republished as current.
- The backend forwards `message_id`, sample time, and backend receive time to the dashboard over WebSocket. The dashboard writes `[DATA_LATENCY]` JSON records to the browser developer console after updating a live reading; these records contain sensor-to-backend, backend-to-dashboard, and sensor-to-dashboard latency in milliseconds.
- Subscribes QoS 1 to `device/control`; checks `device_id`, `command_id`, and boolean LED/buzzer fields. Repeated latest command IDs are ignored.
- Subscribes QoS 1 to retained `weather/current` messages from the backend; only samples marked current are shown as live wind on the OLED. The ESP32 never receives the WeatherAPI key.
- Publishes retained online/actuator status to `device/status`; Last Will publishes retained offline status. Actuator state reflects the buzzer/LED outputs.
- If disconnected, current samples are dropped (not buffered); sensor reads resume on the next minute after connectivity returns.
- Wi-Fi reconnect performs one `WiFi.begin()` call per attempt, waits up to 20 seconds for completion, and then backs off before retrying. Automatic reconnect is disabled so it cannot race the firmware's retry loop.

The backend sends buzzer-on and LED-on for a threshold or imported NCHMF warning. Both remain on until the dashboard acknowledgement sends an all-off command. Use a buzzer module and driver rated for continuous activation; a bare GPIO must not power a high-current load.
