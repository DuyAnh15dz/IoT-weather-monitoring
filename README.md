# IoT Weather Station

Hệ thống giám sát nhiệt độ, độ ẩm và dữ liệu thời tiết, lưu lịch sử và phát cảnh báo đến dashboard cùng thiết bị ESP32.

> Đây là project học tập và bản phát triển thử nghiệm. Hệ thống chưa được kiểm tra đủ để dùng như một kênh cảnh báo khẩn cấp hoặc triển khai production.

## Hệ thống hiện tại

```mermaid
flowchart LR
  DHT[DHT11] --> ESP[ESP32]
  ESP <-->|MQTT| MQ[Mosquitto]
  MQ <-->|MQTT| API[Node.js backend]
  API --> DB[(MySQL)]
  API -->|REST + WebSocket| UI[Dashboard]
  Weather[WeatherAPI: gió, mây] --> API
  RSS[NCHMF RSS: bản tin cảnh báo] --> API
  API -->|MQTT control| ESP
  ESP --> OUT[LED, buzzer, OLED]
```

- **Thiết bị:** ESP32, cảm biến DHT11, OLED SSD1306, LED và buzzer.
- **Dữ liệu thời tiết:** tốc độ/hướng gió và độ phủ mây lấy từ WeatherAPI qua backend; bản tin cảnh báo lấy từ NCHMF RSS.
- **Backend:** Node.js 22, Express, MQTT.js, MySQL2 và WebSocket.
- **Hạ tầng local:** Docker Compose, Mosquitto 2 và MySQL 8.4.
- **Giao tiếp:** MQTT cho số đo, trạng thái và lệnh; REST cho truy vấn; WebSocket cho cập nhật trực tiếp.

Project hiện không đọc LDR hoặc anemometer vật lý. Không nên diễn giải độ ẩm hay độ phủ mây thành dự báo mưa.

## Cấu trúc thư mục

```text
.
├── docker-compose.yml
├── mosquitto/                 # Cấu hình broker và ACL; passwordfile được tạo riêng trên máy
├── server/                    # Backend, dashboard, simulator và package-lock.json
└── firmware/                  # Firmware ESP32, ví dụ secrets và hướng dẫn phần cứng
```

## Chạy backend và dashboard bằng Docker

### Yêu cầu

- Docker Desktop với Docker Compose v2
- PowerShell trên Windows (các lệnh bên dưới dùng cú pháp PowerShell)

### 1. Tạo cấu hình môi trường cục bộ

```powershell
Copy-Item server/.env.example server/.env
```

Trong `server/.env`, đặt mật khẩu cho `backend` và `simulator` khớp với các tài khoản broker sẽ tạo ở bước tiếp theo. `WEATHER_API_KEY` có thể để trống; khi có key hợp lệ, backend mới lấy dữ liệu WeatherAPI.

### 2. Tạo tài khoản broker local

Mosquitto được cấu hình bắt buộc xác thực và ACL. Tạo password file trên máy của bạn; lệnh sẽ hỏi mật khẩu tương tác:

```powershell
$mountSpec = "type=bind,source=$((Get-Location).Path)\mosquitto,target=/mosquitto/config"
docker run --rm -it --mount $mountSpec --entrypoint mosquitto_passwd eclipse-mosquitto:2.0 -c /mosquitto/config/passwordfile backend
docker run --rm -it --mount $mountSpec --entrypoint mosquitto_passwd eclipse-mosquitto:2.0 /mosquitto/config/passwordfile simulator
```

Nhập các mật khẩu vừa chọn vào `MQTT_PASSWORD` và `MQTT_SIMULATOR_PASSWORD` trong `server/.env`. Tạo thêm tài khoản `esp32` nếu kết nối board thật. Không đưa password file hoặc `server/.env` lên GitHub.

### 3. Khởi động dịch vụ

```powershell
docker compose up --build -d
docker compose ps
```

Mở dashboard tại <http://localhost:3000>. Các cổng host mặc định chỉ bind vào `127.0.0.1`; giữ giới hạn này khi chạy local.

Kiểm tra trạng thái backend:

```powershell
Invoke-RestMethod http://localhost:3000/health/live
Invoke-RestMethod http://localhost:3000/health/ready
```

### 4. Gửi số đo mô phỏng

Trong một terminal PowerShell khác:

```powershell
Set-Location server
$env:MQTT_URL = "mqtt://127.0.0.1:1884"
$env:MQTT_SIMULATOR_USERNAME = "simulator"
$env:MQTT_SIMULATOR_PASSWORD = "<mật-khẩu-local-của-simulator>"
npm run simulate
```

Simulator tạo số đo tổng hợp. Đây không phải số liệu cảm biến thực. Nhấn `Ctrl+C` để dừng.

### 5. Dừng dịch vụ

```powershell
docker compose down
```

Lệnh trên giữ volume MySQL. `docker compose down -v` sẽ xóa dữ liệu local trong volume.

## Demo cố vấn Gemini

Dashboard hỗ trợ ba vai trò: admin (toàn quyền), manager (điều chỉnh ngưỡng có ghi lịch sử, thêm tài liệu kiến thức, không quản lý khu/ao) và guest (chỉ xem). Tài khoản demo mặc định là manager / change-this-manager-password và guest / change-this-guest-password; chỉnh các biến DEMO_MANAGER_* và DEMO_GUEST_* trong server/.env; mật khẩu được đồng bộ khi backend khởi động, nên sau khi sửa hãy chạy docker compose up -d --build --force-recreate backend. Khung chat gọi POST /api/v1/advisor/chat từ backend Node.js. Backend ghép câu hỏi với hồ sơ doanh nghiệp và khu/ao đã lưu trong MySQL, hướng dẫn demo được chọn theo từ khóa, cùng số đo cảm biến/thời tiết/cảnh báo hiện có. Gemini chỉ được gọi từ server; trình duyệt không nhận API key.

Cấu hình GEMINI_API_KEY và GEMINI_MODEL trong server/.env. Khi chưa có key, dashboard hiển thị hướng dẫn cấu hình. Free Tier có quota giới hạn; hết quota thì chờ rồi thử lại. Hồ sơ vườn/ao và hướng dẫn đang là dữ liệu demo, chưa phải kho tài liệu chuyên môn đã kiểm duyệt.

Admin, manager và guest dùng chung hồ sơ doanh nghiệp trong MySQL. Admin tạo/sửa khu trồng và ao nuôi; manager và guest chỉ xem. Ngưỡng cảnh báo nhiệt độ cao/thấp, độ ẩm và gió được lưu trong MySQL; mỗi lần thay đổi ghi ngưỡng cũ/mới, tài khoản và thời gian. Manager được sửa ngưỡng; guest chỉ xem. Session bị xóa khi backend khởi động lại.

## Kho kiến thức cố vấn

Admin và manager có thể nhập URL HTTPS công khai hoặc tải TXT, Markdown, PDF có lớp văn bản và DOCX (tối đa 4 MB mỗi file) tại dashboard. Manager chỉ được thêm; admin mới được xóa tài liệu. Các hướng dẫn mưa bão, nắng nóng và dông lốc tích hợp sẵn được hiển thị ở mục riêng, không tính là tài liệu tải lên MySQL. Backend trích xuất văn bản không dùng AI và lưu nội dung cùng nguồn trong MySQL theo doanh nghiệp; PDF scan/ảnh chưa có OCR. Khi câu hỏi khớp từ khóa, các đoạn liên quan được gửi cùng ngữ cảnh sang Gemini để tạo câu trả lời, nên chỉ nhập tài liệu bạn được phép chia sẻ với dịch vụ AI. Nếu không muốn gửi nội dung tới Gemini, có thể dùng kết quả tìm kiếm đoạn trích thay cho bước sinh câu trả lời.

## Firmware ESP32

Firmware nằm tại `firmware/arduino/IoTWeatherStation/IoTWeatherStation.ino`. Chân hiện được cấu hình trong firmware:

| Thành phần | Chân ESP32 |
|---|---:|
| DHT11 data | GPIO18 |
| OLED SDA / SCL | GPIO21 / GPIO22 |
| LED | GPIO26 |
| Buzzer | GPIO25 |

Trước khi upload, sao chép `firmware/arduino/IoTWeatherStation/secrets.example.h` thành `secrets.h`, rồi điền Wi-Fi và broker credentials trên máy local. Không commit `secrets.h`. Board thật cần broker có thể truy cập từ LAN; `127.0.0.1` và hostname nội bộ Docker không truy cập được từ ESP32.


## Dashboard demo trên Vercel

Vercel phục vụ bản tĩnh từ `index.html`; API được proxy qua URL Cloudflare Tunnel trong `vercel.json`. Dashboard cập nhật qua REST polling mỗi 5 giây. Backend Docker và cửa sổ `cloudflared` trên laptop phải chạy để đăng nhập, xem dữ liệu và gửi lệnh. Quick Tunnel tạo URL tạm thời; khi URL đổi, cập nhật destination trong `vercel.json` rồi chạy `npx vercel --prod`. Giữ `index.html` ở root đồng bộ với `server/public/index.html` trước khi deploy.
## API và kênh realtime

- `GET /health/live`, `GET /health/ready`
- `GET /api/v1/readings/latest`, `GET /api/v1/readings`
- `GET /api/v1/devices`, `GET /api/v1/alerts`
- Knowledge: GET list (all signed-in roles); POST URL/file (admin/manager); DELETE (admin only)
- Thresholds: GET `/api/v1/alert-thresholds` (all roles), PUT (admin/manager; each edit audited)
- Built-in demo guides: GET `/api/v1/knowledge/guides` (all signed-in roles)
- POST /api/v1/device/alert (admin): gửi lệnh còi/đèn từ dashboard
- PATCH /api/v1/account/profile, GET/POST /api/v1/farm-units (admin)

- `GET /api/v1/weather/latest`, `GET /api/v1/weather/history`
- WebSocket: `/ws`

## Kiểm tra mã

```powershell
Set-Location server
npm ci
npm run check
```

`npm run check` kiểm tra cú pháp JavaScript. Project hiện chưa có bộ unit/integration test tự động.

## Giới hạn đã biết

- Session demo lưu trong bộ nhớ và sẽ hết hiệu lực khi backend khởi động lại.
- MQTT chưa dùng TLS; chỉ chạy broker trên máy local hoặc mạng tin cậy đã cấu hình phù hợp.
- NCHMF RSS dùng lọc nội dung theo từ khóa/vùng và có thể bỏ sót bản tin địa phương.
- Chưa hoàn thiện tương quan xác nhận, timeout và retry cho việc giao lệnh đến thiết bị.
- Simulator và ngưỡng mô phỏng không chứng minh hiệu năng ngoài môi trường thực.

## Bảo mật và quyền riêng tư

Không commit `.env`, `server/.env`, `firmware/**/secrets.h`, `mosquitto/passwordfile`, dữ liệu database, log hoặc credential. Hãy kiểm tra screenshot, DOCX/PPTX và báo cáo trước khi công khai; các tài liệu môn học có thể chứa tên, mã sinh viên hoặc thông tin cá nhân của thành viên nhóm.

