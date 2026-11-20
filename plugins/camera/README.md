# Camera cho ESP32-S3 — cùng Wi-Fi, điều khiển từ Harness

Module ở cùng mạng LAN với máy tính. Mở Camera trong Right Panel của
Homegrowh Harness, nhấn **Chụp ảnh**, và ảnh JPEG nhận được hiện ngay
trong panel, có nút tải ảnh.

## Live View qua Wi-Fi trong Camera panel

Firmware mới hỗ trợ **xem trực tiếp bằng MJPEG** ngay ở vùng ảnh Camera
trong Homegrowh Harness. Dòng ảnh 320×240 lấy từ chính cảm biến OV5640:
driver chụp ảnh JPEG 2560×1920, ESP32 giải mã ảnh xuống 1/8 rồi mã hóa
JPEG xem trước với chu kỳ mục tiêu 400 ms (FPS thực tế tùy tốc độ phần
cứng, không cam kết 25/30 FPS). Không mở thêm HTTP server ở thiết bị.
Trước khi mã hóa JPEG preview, firmware đổi RGB565 từ thứ tự byte
little-endian của `jpg2rgb565()` sang big-endian mà `fmt2jpg()` yêu cầu.
Nếu bỏ bước này, hình xem trực tiếp sai màu mặc dù JPEG chụp gốc vẫn đúng.
Đây là vấn đề đã được ghi nhận trong
https://github.com/espressif/esp32-camera/issues/422.
Thao tác đổi byte chỉ áp dụng cho live preview Wi-Fi; không tác động JPEG
gốc hoặc buffer RGB565 của LCD preview qua USB.
Firmware gửi các ảnh preview nhỏ qua WebSocket đã có; Camera plugin chỉ
phát luồng `multipart/x-mixed-replace` trên cổng localhost 18765 cho
panel. Không dùng polling JPG hoặc lưu từng khung hình vào DB.

Live View bắt đầu khi panel có người xem và tự dừng khi không còn người
xem, trả lại bộ nhớ PSRAM. Khi đang chụp hoặc truyền ảnh gốc, firmware
tạm dừng phát preview; bấm **Ảnh đã chụp** để xem/tải JPEG gốc và
**Xem trực tiếp** để quay lại luồng camera. Live View và ảnh gốc dùng
chung cảm biến, không chạy hai camera đồng thời. Nếu cả Live View USB
và Live View Wi-Fi cùng bật, Wi-Fi được ưu tiên để tránh tranh buffer.
Firmware cũ chưa hỗ trợ preview sẽ vẫn hiển thị ảnh tĩnh như trước.

## Màn hình Live View USB (mô phỏng LCD, không quay video)

ESP32-S3 giữ nguyên chức năng chụp ảnh gốc 2560x1920 chất lượng JPEG 8
qua Wi-Fi tới Harness. **Khi mở chương trình Live View riêng**, ESP32
giải mã JPEG ngay trên bo với tỉ lệ 1/8, tạo vùng RGB565 **160x120**
và truyền pixel qua cáp USB-UART CH343 (COM6). Trình duyệt vẽ chính
vùng RGB565 này trong khung mô phỏng LCD. Không ghi video hoặc phát
trực tiếp ảnh JPEG 5 MP qua COM.

Trên Windows (ở gốc repo, chỉ cần cài thư viện một lần):

    C:\Users\HP\AppData\Local\Programs\Python\Python311\python.exe -m pip install --target plugins/camera/scripts/.preview-deps -r plugins/camera/scripts/requirements-preview.txt
    C:\Users\HP\AppData\Local\Programs\Python\Python311\python.exe plugins/camera/scripts/preview-usb.py --port COM6

Chương trình tự mở **http://127.0.0.1:18767/** trong trình duyệt.
**Đóng Arduino Serial Monitor trước**: COM6 chỉ cho phép một tiến trình
đọc cổng tại một thời điểm. Nút phóng to chỉ phóng to màn hình giả lập.
Firmware sẽ tự ngừng Live View khi trình duyệt không xem nữa hoặc máy
tính ngắt lệnh điều khiển; tiếp tục chụp ảnh bằng Harness như trước.

Live View sử dụng **2.000.000 baud** qua CH343, nên Serial Monitor khi
debug phải đặt cùng tốc độ này, không còn 115200. Bản mô phỏng dùng cùng
định dạng ảnh RGB565 với màn hình thật, nhưng tốc độ truyền qua COM
không đại diện cho tốc độ kết nối SPI.

## Màn hình TFT thật (ST7735 SPI 1,8 inch)

Firmware đã có trình điều khiển màn hình ST7735 128×160, xoay ngang thành
160×128. Ảnh camera xem trước được hiển thị ở giữa, kích thước 160×120,
với viền đen 4 pixel phía trên và dưới. Màn hình tự hiển thị ảnh sau khi
camera được khởi tạo; không cần mở Live View trên máy tính. Khi Live View
USB hoặc Wi-Fi đang chạy, màn hình chia sẻ khung hình đã giải mã thay vì
lấy thêm một khung hình khác. Ảnh chụp JPEG 5 MP gửi về Harness giữ nguyên.

Nối đúng các tên chân in trên màn hình, không dựa vào vị trí hàng chân:

| Màn hình | ESP32-S3 |
| --- | --- |
| VCC | 3V3 |
| GND | GND |
| CS | GPIO1 (chân ghi 1) |
| RESET | GPIO42 |
| A0 (DC) | GPIO2 |
| SDA (MOSI) | GPIO21 |
| SCK | GPIO14 |
| LED | 3V3 |

Chân 3V3 duy nhất của bo có thể chia qua thanh nguồn **+** trên breadboard
cho VCC và LED, với điều kiện cả ba dây nằm trên cùng đoạn thanh nguồn
có nối điện. **Không nối VCC/LED vào 5V** nếu chưa xác minh khả năng chịu
điện áp của đúng module. Chân header chỉ cắm tạm chưa hàn không bảo đảm
tiếp xúc; cần hàn hoặc dùng đầu nối chắc chắn và kiểm tra chập mạch
trước khi cấp điện. Trình điều khiển SPI không đọc ngược được màn hình,
nên thông báo khởi tạo trong log không chứng minh màn hình đã hoạt động.

Màn hình sử dụng SPI 8 MHz để hạn chế lỗi do dây nối dài/lỏng, không
cần cài thêm thư viện TFT bên ngoài. Loại màn hình khác ST7735, hoặc
module có thứ tự màu/độ lệch hàng khác, có thể cần đổi lệnh thiết lập
trong `firmware/HHCamera/camera_tft.cpp`. Chưa xác nhận hiển thị trên
thiết bị vật lý.

## Nạp code một lần

1. Cài Arduino-ESP32 của Espressif và thư viện **WebSockets** của
   Markus Sattler trong Arduino IDE.
2. Mở firmware/HHCamera/HHCamera.ino.
3. Ở đầu file, điền 3 dòng:

       const char *WIFI_NAME = "TEN_WIFI_2_4GHZ";
       const char *WIFI_PASSWORD = "MAT_KHAU_WIFI";
       const char *PC_IP = "192.168.1.204";

4. Chọn ESP32S3 Dev Module, Flash 16MB, PSRAM OPI,
   partition 16MB có APP từ 3MB, cổng UART COM6 (hoặc số COM mới),
   nhấn Upload.
5. Sau đó chỉ cần cấp nguồn USB 5V từ củ sạc; ESP32 tự kết nối máy tính.

### XCLK 8 MHz và autofocus OV5640

Firmware đặt `cfg.xclk_freq_hz = 8000000` (8 MHz), giữ nguyên
5 MP / JPEG quality 8. XCLK thấp có thể giảm tốc độ khung hình;
nó không thay thế cơ cấu lấy nét của ống kính.

Firmware khởi tạo autofocus liên tục sau mỗi lần init/reset/reconfigure.
Nếu driver có API AF chính thức, firmware sử dụng
`ESP_CAMERA_AF_MODE_AUTO`. Với driver Arduino không biên dịch sẵn AF,
firmware dùng cùng mã AF MCU và trình tự lệnh SCCB của Espressif,
kèm `ov5640_af_firmware.h` trong thư mục sketch. Khi chụp, firmware
đợi tối đa 1,2 giây nếu AF đang di chuyển; nếu AF bị lỗi, ảnh vẫn
được chụp bình thường.

**Quan trọng:** API AF chính thức trong driver `esp32-camera` cần
`CONFIG_CAMERA_AF_SUPPORT=y` (mặc định **tắt** trong Kconfig);
ESP-IDF bật tại `Component config → Camera configuration →
Enable autofocus (OV5640)`. Nhánh Arduino fallback **không đòi
biên dịch lại driver**, nhưng chỉ hoạt động trên module thực sự có
**ống kính AF và cơ cấu truyền động lấy nét**. Chip OV5640 đơn lẻ
không bảo đảm module có phần cứng AF.

Panel hiển thị trạng thái firmware: `Autofocus: đã khởi tạo AUTO`,
`khởi tạo thất bại` hoặc `không hỗ trợ`. Log UART có tiền tố
`[AF]`, trong đó ghi rõ API driver hay chế độ SCCB fallback.
Trạng thái `AUTO` chỉ xác nhận chương trình AF đã khởi động, **không
chứng minh** ống kính vật lý đã di chuyển hoặc ảnh thực tế đã nét.

Tham chiếu: https://github.com/espressif/esp32-camera/blob/master/driver/include/esp_camera_af.h
và https://github.com/espressif/esp32-camera#autofocus-ov5640

**Không có Wi-Fi tạm, token, trang cấu hình, tunnel hay WSS.**
Không cần Arduino IDE sau khi nạp. Mật khẩu Wi-Fi sẽ nằm trong firmware,
không chia sẻ bản code đã điền mật khẩu.

## Máy tính

### Điều chỉnh trực tiếp từ giao diện web (giống CameraWebServer)

Trên panel Camera của Harness, mở **Điều chỉnh camera OV5640**.
Thanh trượt thay đổi trực tiếp các hàm `sensor_t` trong driver
Espressif: brightness, contrast, saturation, sharpness, denoise,
AE level, AEC2, AWB, AEC, AGC, giá trị exposure/gain thủ công và
night mode. Không cần chỉnh rồi build/nạp lại cho mỗi lần thử.
Sau khi nhả thanh trượt, panel chờ xác nhận của ESP32 rồi mới báo đã
áp dụng; sau đó nhấn Chụp ảnh để so sánh 10 cm với 40 cm.

Nếu bật AEC/AGC, các thanh exposure/gain thủ công bị khóa vì sẽ không
có tác dụng. Chế độ night mode là thử nghiệm và có thể gây giảm FPS/
chụp chậm khi cảnh tối. Với ống kính lấy nét cố định, tăng sharpness
không sửa được sai tiêu cự vật lý. Giữ JPEG 2560×1920 quality 8.

Các lựa chọn có hiệu lực ngay và được giữ trong RAM khi camera driver
khôi phục, nhưng sẽ về profile mặc định khi khởi động lại ESP32.
Firmware cũ không có `camera_settings`/`camera_control_ack` sẽ
hiện thông báo cần nạp bản mới; panel không giả vờ áp dụng thông số.
Phần này sử dụng WebSocket của Harness hiện tại, không chạy thêm
CameraWebServer HTTP không xác thực trên LAN.

### Chẩn đoán lỗi chỉ khi vật thể ở gần 10 cm

Firmware gửi `capture_diag` trước mỗi lần chụp và trường `diagnostic`
trong metadata JPEG thành công. Camera panel hiển thị thông tin này trực
tiếp, không cần mở USB Serial Monitor. `q` cho biết trước lúc chụp có
frame sẵn trong hàng đợi hay không; `expLines` là số dòng phơi sáng
ước lượng từ thanh ghi OV5640 (không phải mili-giây), `gainX10` là gain
nhân 10, `psramKB`/`largestKB` là dung lượng bộ nhớ, `rssi` là tín
hiệu Wi-Fi, `elapsedMs` là thời gian lấy/copy frame, `jpegBytes` là
kích thước ảnh JPEG thực tế. Khi camera báo `frame-null` hoặc `JPEG
invalid`, lỗi vẫn được trả về và kèm thông tin chẩn đoán. Thông số là
snapshot không đồng bộ với từng frame, chỉ phục vụ đối chiếu cảnh gần/xa.

Test: chụp vật cách 30-50 cm rồi chụp cùng vật ở 10 cm dưới cùng ánh
sáng; ghi lại dòng diagnostic và thông báo lỗi. Nếu JPEG hợp lệ không có
vấn đề, khoảng cách lấy nét chỉ làm ảnh mờ, không làm `fb_get` thành
`null`. Firmware không tự kết luận lỗi do lấy nét.

### Tối ưu chất lượng ảnh OV5640 (ISP trên cảm biến)

Firmware áp dụng profile ISP trung tính cho OV5640 sau khi khởi
tạo và sau khi khôi phục camera: AWB/AGC/AEC tự động, white balance mode
auto (0), special effect normal (0), colorbar tắt, gamma/DCW bật,
sửa điểm ảnh lỗi và hiệu chỉnh độ sáng rìa ống kính; giữ denoise,
sharpness, saturation theo mặc định driver thay vì ép thủ công.
Giới hạn auto-gain là 16×
qua thanh ghi 0x3A18/0x3A19: 12× trước đó làm ảnh quá tối, còn
32× có thể khuếch đại nhiễu màu. Thanh **Giới hạn gain tự động (×)**
8–63 trong panel vẫn cho phép điều chỉnh ngay (khi AGC bật).
Mức bù phơi sáng mặc định 0, vẫn giữ night mode tắt nhằm tránh
kéo dài nhiều chu kỳ frame ở vật thể gần. Serial in [ISP] cùng
các lỗi áp dụng. `gainLimitX` trên dòng diagnostic là mức giới
hạn thực đọc từ sensor; `gainX10` là gain đang dùng nhân 10.

Tham chiếu cấu hình từ GitHub chính thức:
- https://github.com/espressif/esp32-camera/blob/master/sensors/ov5640.c
- https://github.com/espressif/esp32-camera/blob/master/sensors/private_include/ov5640_settings.h
- https://github.com/espressif/arduino-esp32/blob/master/libraries/ESP32/examples/Camera/CameraWebServer/CameraWebServer.ino

Giới hạn gain 16× là lựa chọn thử nghiệm cho thiết bị này, KHÔNG phải
giá trị tối ưu chính thức của Espressif. Nhiễu màu vẫn có thể bắt nguồn
từ cảm biến, ánh sáng, nguồn cấp hay đường dữ liệu, không chỉ ISP.

Thử nghiệm chụp vật gần: firmware tắt riêng OV5640 AEC night mode qua
thanh ghi 0x3A00 bit 2, có log [ISP] before/after. Night mode có thể
kéo dài phơi sáng qua nhiều frame khi vật che gần kín ống kính; tắt chế
độ này nhằm kiểm chứng nguyên nhân fb_get timeout theo cảnh tối.
Vẫn bật tự động phơi sáng và giữ nguyên ISP/JPEG, nhưng ảnh trong tối
có thể tối hơn. Cần so sánh vật gần đủ sáng với vật gần che tối và xem
log cam_hal nếu còn lỗi; đây chưa phải kết luận đã sửa xong trên máy thật.

Không thay đổi độ phân giải 2560x1920, JPEG quality 8, giao thức Wi-Fi
hay USB Live View. Đổi lại, ảnh thiếu sáng có thể tối hơn; nên bổ sung
ánh sáng từ phía trước. Chưa có số đo trước/sau trên bo thật cho cấu hình
này; không thể sửa mất nét quang học hoặc nhiễu phần cứng chỉ bằng ISP.

Camera extension đã khai báo trong configs/extension.toml. Cài và mở
extension trong Harness. Cổng 18765 dành cho panel localhost và
cổng 18766 dành cho WebSocket camera ở địa chỉ LAN của máy tính.

Giữ hai thiết bị trên cùng mạng Wi-Fi/LAN. Nếu Firewall ngăn ESP32
kết nối, chỉ cho phép cổng TCP 18766 trên mạng Private đáng tin cậy.
Không chuyển tiếp cổng ra Internet. Cổng thiết bị không có xác thực
vì đây là prototype đơn giản; thiết bị khác trong cùng LAN có thể giả
làm camera. Không sử dụng trên mạng công cộng.

Giao thức nội bộ: Harness gửi capture với requestId dạng UUID; ESP32 trả
metadata text (image/jpeg và size) rồi frame nhị phân chứa JPEG.

## Lưu ý phần cứng

Sơ đồ chân đang dùng ESP32S3_EYE; chip N16R8 chỉ xác nhận bộ nhớ,
không xác nhận chân của bo camera. Nếu Serial Monitor báo
Camera init failed cần xác minh cáp và sơ đồ chân đúng bo.

Ảnh chụp dùng JPEG chất lượng cao (quality=8) và độ phân giải tối đa
mà driver hỗ trợ trên cảm biến phát hiện được, tối đa 5 MP nếu là
OV5640. Serial Monitor in mã sensor PID khi khởi động và kích thước
ảnh thực tế mỗi lần chụp. Ảnh được gửi thành các WebSocket frame 8 KiB
theo đợt tối đa 128 KiB; Harness chỉ xác nhận mỗi đợt thay vì từng
frame. Điều này giảm khoảng 76 lần đợi ACK của ảnh 620 KiB xuống
4 lần. Gói metadata có `ackBytes: 131072` để chọn giao thức mới;
thiết bị cũ không gửi trường này vẫn nhận ACK theo từng frame.
Harness ghép JPEG theo đúng kích thước đã khai báo và hiển thị tiến độ.
Hết 30 giây
không có dữ liệu mới thì báo lỗi, không giới hạn toàn bộ đường truyền
ở 30 giây (nhưng sẽ dừng sau tối đa 3 phút).

Serial Monitor hiển thị `transferMs` và `throughputKBps` khi Harness
xác nhận đã nhận đủ JPEG. Đó là tốc độ chuyển dữ liệu ảnh thực tế,
không bao gồm thời gian chụp/sao chép (`captureAndCopyMs`). Nếu
thời gian này lớn hoặc không có frame, tối ưu mạng sẽ không giải quyết
được lỗi camera.

## Các tính năng màn hình dự kiến phát triển sau

- Nút trên màn hình hoặc nút vật lý sẽ gọi chức năng chụp tại ESP32,
  thay vì panel trên PC gửi lệnh. Không cần dây COM6, COM chỉ dùng để
  nạp code và xem log trong giai đoạn phát triển.
- Mở rộng giao diện để hiển thị nút điều khiển và kết quả phân tích trên
  màn hình. Hiện tại màn hình chỉ hiển thị ảnh xem trước từ camera.
- Kết quả LLM nhận lại dưới dạng văn bản/JSON và hiển thị ngay trên
  màn hình. Khi không còn dùng máy tính Harness, thay backend WebSocket
  LAN bằng endpoint HTTPS/WebSocket phù hợp với dịch vụ phân tích; địa
  chỉ PC và cổng 18766 hiện nay không phải là phần cứng bắt buộc.
- Màn hình và việc gửi ảnh lên mạng là hai đường dữ liệu **khác nhau**:
  màn hình dùng bus SPI nội bộ; yêu cầu LLM ở xa vẫn cần Wi-Fi/mạng.
  Với phiên bản độc lập dùng Internet cần xác thực và TLS thay cho
  WebSocket LAN prototype không xác thực hiện tại.

Kiểm tra Serial Monitor ở 115200 baud. Khi nạp gặp COM6 busy hoặc
Access denied, hãy đóng Serial Monitor trước khi Upload.

### Khi Camera ready nhưng chụp trả NULL

Lỗi OV5640 trả \`NULL\` sau ảnh đầu tiên đã được tái hiện và xác định:
trong cùng firmware, ba ảnh 2560×1920 chụp **trước Wi-Fi** đều thành
công; sau khi Wi-Fi STA được bật, khung hình đã xếp hàng trước đó
vẫn gửi được, nhưng khung hình kế tiếp bị timeout. ESP32-S3 có thể
gặp lỗi pipeline GDMA của camera khi khởi tạo Wi-Fi sau camera.

Firmware hiện khởi tạo Wi-Fi **trước**, rồi mới \`esp_camera_init()\`.
Thử nghiệm tiếp theo cho thấy ảnh có thể timeout sau 15 giây nghỉ.
Đã chuyển sang XCLK 10 MHz, 2 frame buffer và CAMERA_GRAB_LATEST,
ưu tiên tái cấu hình driver khi không lấy được frame. Bản cuối đã
chụp **5/5 ảnh thực tế** qua hai phiên WebSocket riêng biệt, mỗi ảnh
cách nhau 15 giây. Độ phân giải 2560×1920 và JPEG quality 8 giữ nguyên.
Một vài khung cần khoảng 5–6 giây khôi phục driver; đây là kết quả
thử nghiệm, không bảo đảm camera sẽ không bao giờ gặp lỗi.

Firmware hiện sao chép JPEG sang PSRAM riêng rồi trả frame buffer
cho camera **trước khi** gửi qua Wi-Fi. Cách này bảo vệ vòng đời
frame buffer khỏi đường truyền chậm, nhưng bài thử sau đó vẫn ghi
nhận NULL; không được coi đây là biện pháp chữa lỗi DMA hoàn chỉnh.
Không tự động hạ độ phân giải hay chất lượng ảnh. Nếu Wi-Fi bị mất
trong lúc camera hoạt động, khởi động lại thiết bị để bảo đảm DMA
được thiết lập sau Wi-Fi.

Nếu còn gặp \`NULL\` sau khi thay đổi nguồn điện/phần cứng, cần kiểm tra
nguồn cấp, cáp FPC và log driver. Reset bằng EN/RTS không nhất thiết
ngắt nguồn cảm biến trên bo không đấu PWDN/RESET.

Kiểm tra end-to-end bằng thiết bị thật (dùng khi Camera worker trong
Harness không chiếm cổng 18765/18766), với cổng thiết bị bind
vào địa chỉ LAN thực tế của máy tính:

    node plugins/camera/scripts/capture-real.mjs D:/homegrowh_harness/plugins/camera/captures/real-check.jpg 3 15000

Lệnh sẽ yêu cầu ba ảnh liên tiếp, không coi một ảnh thành công là đủ
để kết luận camera chụp lặp lại ổn định.

## Kiểm thử máy tính

    npm --prefix plugins/camera run typecheck
    npm --prefix plugins/camera run build
    npm --prefix plugins/camera test
