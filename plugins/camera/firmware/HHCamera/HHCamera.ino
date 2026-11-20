/*
 * Homegrowh Harness Camera - simple local Wi-Fi firmware for ESP32-S3 N16R8.
 *
 * One-time setup: enter the Wi-Fi name/password below and upload via USB-UART.
 * The computer and ESP32 must be on the same Wi-Fi/LAN.
 *
 * No temporary hotspot, web configuration portal, token or Internet tunnel.
 * No USB connection is required after flashing: a 5 V phone charger suffices.
 *
 * Dependencies: ESP32 by Espressif Systems + WebSockets by Markus Sattler.
 * Board: ESP32S3 Dev Module, Flash 16MB, PSRAM OPI, USB CDC On Boot Disabled.
 *
 * CAUTION: Camera GPIO mapping below is ESP32S3_EYE, not guaranteed by
 * the N16R8 marking. Check the actual carrier pinout if camera init fails.
 */
#include <Arduino.h>
#include <WiFi.h>
#include <WebSocketsClient.h>
#include "esp_camera.h"
#include "esp_heap_caps.h"
#include "img_converters.h"
#include "sdkconfig.h"
#include "camera_tft.h"
#include <string>

// Espressif's OV5640 autofocus is an optional esp32-camera component.
// The header alone is not enough: its Kconfig flag must be enabled when
// building the camera driver. Do not claim AF is active if it is compiled out.
#if defined(CONFIG_CAMERA_AF_SUPPORT) && CONFIG_CAMERA_AF_SUPPORT && __has_include("esp_camera_af.h")
#include "esp_camera_af.h"
#define HH_OV5640_AF_BUILT 1
#else
#define HH_OV5640_AF_BUILT 0
#include "ov5640_af_firmware.h"
#endif

// === CHI CAN SUA BA DONG NAY MOT LAN TRUOC KHI NAP ===
const char *WIFI_NAME = "Xin chào";
const char *WIFI_PASSWORD = "27108280";
const char *PC_IP = "192.168.1.204";
// ===================================================
constexpr uint16_t PC_PORT = 18766;
constexpr size_t JPEG_CHUNK_BYTES = 8U * 1024U;
// Let 16 bounded WebSocket messages go out before waiting for one ACK.
// This eliminates the ~76 Wi-Fi round-trips needed by a 620KB JPEG.
constexpr size_t JPEG_ACK_BYTES = 128U * 1024U;
constexpr uint32_t CHUNK_ACK_TIMEOUT_MS = 20000;
// Avoid a tight loop of deinit/init attempts if the camera cable or power
// is unstable. A subsequent capture may retry after this cooldown.
constexpr uint32_t CAMERA_REOPEN_COOLDOWN_MS = 5000;
// CH343 USB-UART: stream pre-rendered RGB565 LCD pixels to the PC.
// Serial Monitor must be set to the same baud if used for diagnostics.
constexpr uint32_t USB_PREVIEW_BAUD = 2000000;
constexpr uint16_t PREVIEW_WIDTH = 160;
constexpr uint16_t PREVIEW_HEIGHT = 120;
constexpr uint16_t PREVIEW_SOURCE_WIDTH = 320;
constexpr size_t PREVIEW_BYTES = PREVIEW_WIDTH * PREVIEW_HEIGHT * 2U;
constexpr uint32_t PREVIEW_INTERVAL_MS = 400;
constexpr uint32_t PREVIEW_CLIENT_TIMEOUT_MS = 3500;
// LCD is always on when camera frames are available; the PC preview is optional.
constexpr uint32_t TFT_PREVIEW_INTERVAL_MS = 400;
// The PC receives a true live MJPEG stream over its localhost Camera panel.
// Decode full-resolution frames into a 320x240 thumbnail in the ESP32 ISP
// pipeline without changing sensor resolution or the still-image transfer.
constexpr uint32_t WIFI_PREVIEW_INTERVAL_MS = 400;
constexpr size_t WIFI_PREVIEW_MAX_JPEG_BYTES = 192U * 1024U;
// 20-byte header "HHV1", length/width/height/seq/Adler32, then RGB565 pixels.
constexpr uint8_t PREVIEW_MAGIC[4] = {'H', 'H', 'V', '1'};
// Neutral OV5640 ISP profile. Keep FULL 2560x1920 JPEG8.
// A previous 32x ceiling with forced noise reduction/sharpening/saturation
// could amplify chroma noise and make colour artifacts worse in low light.
// 12x was too dark, so use a conservative 16x ceiling while leaving the
// sensor's colour, sharpening and denoise defaults unchanged.
// OV5640 gain registers use 0x10 = 1x; the UI can adjust the ceiling live.
constexpr uint16_t OV5640_MAX_AUTO_GAIN = 0x0100;
constexpr int OV5640_AE_LEVEL = 0;
// OV5640 AEC night mode may integrate across multiple frames when an
// object suddenly covers most of the lens. This can delay VSYNC and
// make esp_camera_fb_get() time out. Compare near/dark captures with
// the documented 0x3A00[2] night-mode bit disabled.
constexpr bool OV5640_DISABLE_NIGHT_MODE = true;
// Same sensor controls as ESP32 CameraWebServer's /control endpoint, but
// carried over the EXISTING Harness WebSocket instead of exposing an
// unauthenticated HTTP server on the handheld device.
struct CameraAdjustment {
  const char *name;
  int minValue;
  int maxValue;
};
constexpr CameraAdjustment CAMERA_ADJUSTMENTS[] = {
  {"brightness", -2, 2}, {"contrast", -2, 2}, {"saturation", -2, 2},
  {"sharpness", -2, 2}, {"denoise", 0, 8}, {"ae_level", -2, 2},
  {"aec2", 0, 1}, {"awb", 0, 1}, {"aec", 0, 1}, {"agc", 0, 1},
  {"aec_value", 0, 1200}, {"agc_gain", 0, 30}, {"night_mode", 0, 1},
  {"gain_ceiling_x", 8, 63},
};
constexpr size_t CAMERA_ADJUSTMENT_COUNT =
  sizeof(CAMERA_ADJUSTMENTS) / sizeof(CAMERA_ADJUSTMENTS[0]);
bool adjustmentOverridden[CAMERA_ADJUSTMENT_COUNT] = {};
int adjustmentValues[CAMERA_ADJUSTMENT_COUNT] = {};

WebSocketsClient ws;
camera_config_t cameraSettings = {};
struct ImageTransfer {
  uint8_t *jpeg = nullptr; // PSRAM-owned copy, NOT a camera driver frame
  size_t len = 0;
  uint16_t width = 0;
  uint16_t height = 0;
  std::string requestId;
  size_t sent = 0;
  size_t acked = 0;
  uint32_t sentAt = 0;
  uint32_t transferStartedAt = 0;
};
ImageTransfer transfer;
bool wsStarted = false;
bool cameraReady = false;
bool cameraAutofocusReady = false;
const char *cameraAutofocusState = "not_initialized";
bool cameraInitialized = false;
String cameraError;
bool cameraReopenAttempted = false;
uint32_t lastCameraReopenAt = 0;
uint32_t lastWifiAttempt = 0;
bool previewEnabled = false;
bool wifiPreviewEnabled = false;
uint32_t lastWifiPreviewAt = 0;
uint8_t *wifiPreviewDecoded = nullptr;
uint32_t previewHeartbeatAt = 0;
uint32_t lastPreviewFrameAt = 0;
uint32_t previewSequence = 0;
uint8_t *previewDecoded = nullptr;
uint8_t *previewPixels = nullptr;
uint8_t *tftDecoded = nullptr;
uint32_t lastTftFrameAt = 0;
bool tftAllocationFailed = false;
char previewCommand[20] = {};
uint8_t previewCommandLength = 0;

void stopPreview() {
  previewEnabled = false;
  if (previewDecoded) heap_caps_free(previewDecoded);
  if (previewPixels) heap_caps_free(previewPixels);
  previewDecoded = nullptr;
  previewPixels = nullptr;
}

void stopWifiPreview() {
  wifiPreviewEnabled = false;
  if (wifiPreviewDecoded) heap_caps_free(wifiPreviewDecoded);
  wifiPreviewDecoded = nullptr;
}

void startWifiPreview() {
  if (!cameraReady) return;
  if (!wifiPreviewDecoded)
    wifiPreviewDecoded = static_cast<uint8_t *>(
      heap_caps_malloc(PREVIEW_SOURCE_WIDTH * (PREVIEW_SOURCE_WIDTH * 3U / 4U) * 2U,
        MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  wifiPreviewEnabled = wifiPreviewDecoded != nullptr;
  lastWifiPreviewAt = millis();
  Serial.println(wifiPreviewEnabled ? "[PREVIEW] Wi-Fi MJPEG enabled 320x240" :
    "[PREVIEW] Wi-Fi MJPEG disabled: insufficient PSRAM");
}

void readPreviewCommands() {
  while (Serial.available()) {
    const char c = static_cast<char>(Serial.read());
    if (c == '\n' || c == '\r') {
      previewCommand[previewCommandLength] = '\0';
      if (strcmp(previewCommand, "HH_PREVIEW_ON") == 0) {
        if (!previewDecoded) previewDecoded = static_cast<uint8_t *>(
          heap_caps_malloc(PREVIEW_SOURCE_WIDTH * PREVIEW_HEIGHT * 2U,
            MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
        if (!previewPixels) previewPixels = static_cast<uint8_t *>(
          heap_caps_malloc(PREVIEW_BYTES, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
        previewEnabled = previewDecoded && previewPixels;
        previewHeartbeatAt = millis();
        lastPreviewFrameAt = millis();
        if (!previewEnabled) stopPreview();
        Serial.println(previewEnabled ? "[PREVIEW] ON 160x120 RGB565" : "[PREVIEW] Not enough PSRAM");
      } else if (strcmp(previewCommand, "HH_PREVIEW_PING") == 0) {
        if (previewEnabled) previewHeartbeatAt = millis();
      } else if (strcmp(previewCommand, "HH_PREVIEW_OFF") == 0) {
        stopPreview();
        Serial.println("[PREVIEW] OFF");
      }
      previewCommandLength = 0;
    } else if (previewCommandLength < sizeof(previewCommand) - 1) {
      previewCommand[previewCommandLength++] = c;
    } else {
      previewCommandLength = 0;
    }
  }
}

uint32_t previewAdler32(const uint8_t *bytes, size_t length) {
  uint32_t a = 1;
  uint32_t b = 0;
  for (size_t i = 0; i < length; ++i) {
    a += bytes[i];
    if (a >= 65521) a -= 65521;
    b += a;
    if (b >= 65521) b -= 65521;
  }
  return (b << 16) | a;
}

void putPreviewU16(uint8_t *out, uint16_t value) {
  out[0] = static_cast<uint8_t>(value);
  out[1] = static_cast<uint8_t>(value >> 8);
}

void putPreviewU32(uint8_t *out, uint32_t value) {
  putPreviewU16(out, static_cast<uint16_t>(value));
  putPreviewU16(out + 2, static_cast<uint16_t>(value >> 16));
}

void pumpUsbPreview() {
  if (!previewEnabled) return;
  const uint32_t now = millis();
  if (now - previewHeartbeatAt > PREVIEW_CLIENT_TIMEOUT_MS) {
    stopPreview();
    return;
  }
  // Camera is shared; the original full-resolution Wi-Fi capture always
  // takes precedence over LCD preview frames.
  if (!cameraReady || transfer.jpeg || wifiPreviewEnabled ||
      now - lastPreviewFrameAt < PREVIEW_INTERVAL_MS) return;
  lastPreviewFrameAt = now;
  camera_fb_t *frame = esp_camera_fb_get();
  if (!frame) return; // no Wi-Fi capture recovery from optional Live View
  const bool decoded = frame->format == PIXFORMAT_JPEG &&
    frame->width == 2560 && frame->height == 1920 &&
    jpg2rgb565(frame->buf, frame->len, previewDecoded, JPG_SCALE_8X);
  esp_camera_fb_return(frame);
  if (!decoded) return;

  // 2560x1920 / 8 => 320x240; decimate to LCD-ready 160x120 RGB565.
  for (uint16_t y = 0; y < PREVIEW_HEIGHT; ++y) {
    for (uint16_t x = 0; x < PREVIEW_WIDTH; ++x) {
      const size_t from = (static_cast<size_t>(y) * 2 * PREVIEW_SOURCE_WIDTH + x * 2) * 2;
      const size_t to = (static_cast<size_t>(y) * PREVIEW_WIDTH + x) * 2;
      previewPixels[to] = previewDecoded[from];
      previewPixels[to + 1] = previewDecoded[from + 1];
    }
  }
  // Share the same pixels with the physical LCD, without changing USB bytes.
  if (CameraTft::ready()) {
    CameraTft::draw160x120(previewPixels);
    lastTftFrameAt = millis();
  }
  uint8_t header[20] = {};
  memcpy(header, PREVIEW_MAGIC, 4);
  putPreviewU32(header + 4, PREVIEW_BYTES);
  putPreviewU16(header + 8, PREVIEW_WIDTH);
  putPreviewU16(header + 10, PREVIEW_HEIGHT);
  putPreviewU32(header + 12, ++previewSequence);
  putPreviewU32(header + 16, previewAdler32(previewPixels, PREVIEW_BYTES));
  Serial.write(header, sizeof(header));
  Serial.write(previewPixels, PREVIEW_BYTES);
}

void pumpWifiPreview() {
  if (!wifiPreviewEnabled || !wifiPreviewDecoded || !cameraReady ||
      transfer.jpeg || WiFi.status() != WL_CONNECTED) return;
  const uint32_t now = millis();
  if (now - lastWifiPreviewAt < WIFI_PREVIEW_INTERVAL_MS) return;
  lastWifiPreviewAt = now;
  camera_fb_t *frame = esp_camera_fb_get();
  if (!frame) return;  // Preview must not trigger costly still-image recovery.
  const bool decoded = frame->format == PIXFORMAT_JPEG &&
    frame->width == 2560 && frame->height == 1920 &&
    jpg2rgb565(frame->buf, frame->len, wifiPreviewDecoded, JPG_SCALE_8X);
  esp_camera_fb_return(frame);
  if (!decoded) return;

  // The TFT needs native little-endian pixels. Render BEFORE the byte swap
  // that is necessary for Wi-Fi MJPEG's fmt2jpg().
  if (CameraTft::ready()) {
    CameraTft::draw320x240(wifiPreviewDecoded);
    lastTftFrameAt = millis();
  }
  // esp_jpeg's jpg2rgb565() emits little-endian pixels (low byte first),
  // but esp32-camera's fmt2jpg(PIXFORMAT_RGB565) expects big-endian pixels.
  // Without this swap the live MJPEG has psychedelic colours, while the
  // still-photo JPEG (sent untouched) remains correct. See esp32-camera #422.
  // Swap only the Wi-Fi thumbnail, not USB LCD RGB565 or full-res captures.
  constexpr size_t PREVIEW_RGB565_BYTES =
    PREVIEW_SOURCE_WIDTH * (PREVIEW_SOURCE_WIDTH * 3U / 4U) * 2U;
  for (size_t i = 0; i < PREVIEW_RGB565_BYTES; i += 2) {
    const uint8_t low = wifiPreviewDecoded[i];
    wifiPreviewDecoded[i] = wifiPreviewDecoded[i + 1];
    wifiPreviewDecoded[i + 1] = low;
  }

  uint8_t *thumbnail = nullptr;
  size_t bytes = 0;
  if (!fmt2jpg(wifiPreviewDecoded,
        PREVIEW_RGB565_BYTES,
        PREVIEW_SOURCE_WIDTH, PREVIEW_SOURCE_WIDTH * 3U / 4U,
        PIXFORMAT_RGB565, 72, &thumbnail, &bytes)) return;
  const bool valid = thumbnail && bytes >= 4 &&
    bytes <= WIFI_PREVIEW_MAX_JPEG_BYTES &&
    thumbnail[0] == 0xFF && thumbnail[1] == 0xD8 &&
    thumbnail[bytes - 2] == 0xFF && thumbnail[bytes - 1] == 0xD9;
  if (valid) {
    String meta = "{\"type\":\"preview_frame\",\"size\":" + String(bytes) + "}";
    // A preview is one bounded binary message. Never mingle it with the
    // chunked still-JPEG protocol, and never hold a driver frame in transit.
    if (!ws.sendTXT(meta) || !ws.sendBIN(thumbnail, bytes)) ws.disconnect();
  }
  free(thumbnail); // fmt2jpg owns an ordinary malloc() output buffer.
}

void pumpTftPreview() {
  if (!CameraTft::ready() || !cameraReady || transfer.jpeg ||
      wifiPreviewEnabled || previewEnabled ||
      millis() - lastTftFrameAt < TFT_PREVIEW_INTERVAL_MS) return;
  lastTftFrameAt = millis();
  if (!tftDecoded && !tftAllocationFailed) {
    tftDecoded = static_cast<uint8_t *>(heap_caps_malloc(
      PREVIEW_SOURCE_WIDTH * (PREVIEW_SOURCE_WIDTH * 3U / 4U) * 2U,
      MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
    if (!tftDecoded) {
      tftAllocationFailed = true;
      Serial.println("[TFT] Not enough PSRAM for 320x240 LCD preview");
    }
  }
  if (!tftDecoded) return;
  camera_fb_t *frame = esp_camera_fb_get();
  if (!frame) return; // Never interfere with still-image recovery.
  const bool decoded = frame->format == PIXFORMAT_JPEG &&
    frame->width == 2560 && frame->height == 1920 &&
    jpg2rgb565(frame->buf, frame->len, tftDecoded, JPG_SCALE_8X);
  esp_camera_fb_return(frame);
  if (decoded) CameraTft::draw320x240(tftDecoded);
}

void applyOv5640ImageTuning() {
  sensor_t *sensor = esp_camera_sensor_get();
  if (!sensor || sensor->id.PID != OV5640_PID) return;
  // This runs only after camera init/reconfigure/reset, and never while a
  // frame buffer is held or the WebSocket is transmitting a JPEG.
  unsigned failed = 0;
  const auto set = [&](const char *name, int (*setter)(sensor_t *, int), int value) {
    if (!setter) {
      Serial.printf("[ISP] %s unavailable\n", name);
      ++failed;
      return;
    }
    const int rc = setter(sensor, value);
    if (rc != 0) {
      Serial.printf("[ISP] %s=%d failed: %d\n", name, value, rc);
      ++failed;
    }
  };

  // Official Espressif OV5640 driver: special_effect=0 is normal colour,
  // wb_mode=0 is auto, and the ISP offers gamma, DCW and pixel correction.
  // Keep AWB, AGC and AEC automatic; never use fixed exposure/gain here.
  set("whitebal", sensor->set_whitebal, 1);
  set("wb_mode", sensor->set_wb_mode, 0);
  set("awb_gain", sensor->set_awb_gain, 1);
  set("special_effect", sensor->set_special_effect, 0);
  set("colorbar", sensor->set_colorbar, 0);
  set("gain_ctrl", sensor->set_gain_ctrl, 1);
  set("exposure_ctrl", sensor->set_exposure_ctrl, 1);
  set("ae_level", sensor->set_ae_level, OV5640_AE_LEVEL);
  set("bpc", sensor->set_bpc, 1);
  set("wpc", sensor->set_wpc, 1);
  set("raw_gma", sensor->set_raw_gma, 1);
  set("dcw", sensor->set_dcw, 1);
  set("lenc", sensor->set_lenc, 1);
  // Do not force custom CIP noise reduction, edge sharpening or UV saturation.
  // Keep the OV5640 driver's known-good defaults (or explicit UI overrides).

  // OV5640-specific AEC gain limit: 0x3A18[1:0] = gain[9:8],
  // 0x3A19[7:0] = gain[7:0]. The generic GAINCEILING_8X enum does NOT
  // encode these register units in esp32-camera's OV5640 implementation,
  // so write the sensor-specific limit with the public register API.
  if (!sensor->set_reg ||
      sensor->set_reg(sensor, 0x3A18, 0x03, OV5640_MAX_AUTO_GAIN >> 8) != 0 ||
      sensor->set_reg(sensor, 0x3A19, 0xFF, OV5640_MAX_AUTO_GAIN & 0xFF) != 0) {
    Serial.println("[ISP] OV5640 gain ceiling write failed");
    ++failed;
  }
  if (sensor->get_reg) {
    const int nightBefore = sensor->get_reg(sensor, 0x3A00, 0x04);
    if (nightBefore < 0) {
      Serial.println("[ISP] OV5640 night mode register read failed");
      ++failed;
    } else if (OV5640_DISABLE_NIGHT_MODE && sensor->set_reg &&
               sensor->set_reg(sensor, 0x3A00, 0x04, 0) != 0) {
      Serial.println("[ISP] OV5640 night mode disable failed");
      ++failed;
    }
    const int nightAfter = sensor->get_reg(sensor, 0x3A00, 0x04);
    Serial.printf("[ISP] OV5640 AEC night mode: before=%d after=%d (bit 0x04)\n",
      nightBefore >= 0 ? !!(nightBefore & 0x04) : -1,
      nightAfter >= 0 ? !!(nightAfter & 0x04) : -1);
  }
  Serial.printf("[ISP] OV5640 neutral profile: 2560x1920 JPEG8, "
    "effect=%d wbMode=%d gamma=%d native denoise=%d sharpness=%d saturation=%d "
    "maxGain=%.1fx aeLevel=%d, failed=%u\n",
    sensor->status.special_effect, sensor->status.wb_mode, sensor->status.raw_gma,
    sensor->status.denoise, sensor->status.sharpness, sensor->status.saturation,
    static_cast<float>(OV5640_MAX_AUTO_GAIN) / 16.0f, OV5640_AE_LEVEL, failed);
}

int adjustmentIndex(const std::string &name) {
  for (size_t i = 0; i < CAMERA_ADJUSTMENT_COUNT; ++i) {
    if (name == CAMERA_ADJUSTMENTS[i].name) return static_cast<int>(i);
  }
  return -1;
}

int applyCameraAdjustment(sensor_t *sensor, size_t index, int value) {
  if (!sensor || sensor->id.PID != OV5640_PID || index >= CAMERA_ADJUSTMENT_COUNT)
    return -1;
  // Avoid changing framesize/quality/clock: the full-resolution camera,
  // DMA allocation and USB RGB565 live preview rely on those remaining fixed.
  switch (index) {
    case 0: return sensor->set_brightness ? sensor->set_brightness(sensor, value) : -1;
    case 1: return sensor->set_contrast ? sensor->set_contrast(sensor, value) : -1;
    case 2: return sensor->set_saturation ? sensor->set_saturation(sensor, value) : -1;
    case 3: return sensor->set_sharpness ? sensor->set_sharpness(sensor, value) : -1;
    case 4: return sensor->set_denoise ? sensor->set_denoise(sensor, value) : -1;
    case 5: return sensor->set_ae_level ? sensor->set_ae_level(sensor, value) : -1;
    case 6: return sensor->set_aec2 ? sensor->set_aec2(sensor, value) : -1;
    case 7: return sensor->set_whitebal ? sensor->set_whitebal(sensor, value) : -1;
    case 8: return sensor->set_exposure_ctrl ? sensor->set_exposure_ctrl(sensor, value) : -1;
    case 9: return sensor->set_gain_ctrl ? sensor->set_gain_ctrl(sensor, value) : -1;
    case 10: return sensor->set_aec_value ? sensor->set_aec_value(sensor, value) : -1;
    case 11: return sensor->set_agc_gain ? sensor->set_agc_gain(sensor, value) : -1;
    case 12: return sensor->set_reg ? sensor->set_reg(sensor, 0x3A00, 0x04, value ? 0x04 : 0) : -1;
    case 13: {
      if (!sensor->set_reg) return -1;
      const uint16_t ceiling = static_cast<uint16_t>(value * 16);
      const int high = sensor->set_reg(sensor, 0x3A18, 0x03, ceiling >> 8);
      const int low = sensor->set_reg(sensor, 0x3A19, 0xFF, ceiling & 0xFF);
      return high == 0 && low == 0 ? 0 : -1;
    }
    default: return -1;
  }
}

int currentAdjustment(sensor_t *sensor, size_t index) {
  if (!sensor || sensor->id.PID != OV5640_PID) return 0;
  const camera_status_t &s = sensor->status;
  switch (index) {
    case 0: return s.brightness;
    case 1: return s.contrast;
    case 2: return s.saturation;
    case 3: return s.sharpness;
    case 4: return s.denoise;
    case 5: return s.ae_level;
    case 6: return s.aec2;
    case 7: return s.awb;
    case 8: return s.aec;
    case 9: return s.agc;
    case 10: return s.aec_value;
    case 11: return s.agc_gain;
    case 12: {
      const int reg = sensor->get_reg ? sensor->get_reg(sensor, 0x3A00, 0x04) : -1;
      return reg >= 0 ? !!(reg & 0x04) : -1;
    }
    case 13: {
      if (!sensor->get_reg) return -1;
      const int high = sensor->get_reg(sensor, 0x3A18, 0x03);
      const int low = sensor->get_reg(sensor, 0x3A19, 0xFF);
      return high >= 0 && low >= 0 ? (((high & 0x03) << 8) | (low & 0xFF)) / 16 : -1;
    }
    default: return 0;
  }
}

void reapplyCameraAdjustmentOverrides() {
  sensor_t *sensor = esp_camera_sensor_get();
  if (!sensor || sensor->id.PID != OV5640_PID) return;
  for (size_t i = 0; i < CAMERA_ADJUSTMENT_COUNT; ++i) {
    if (!adjustmentOverridden[i]) continue;
    const int rc = applyCameraAdjustment(sensor, i, adjustmentValues[i]);
    if (rc != 0) Serial.printf("[ISP] Restore control %s=%d failed: %d\n",
      CAMERA_ADJUSTMENTS[i].name, adjustmentValues[i], rc);
  }
}

#if !HH_OV5640_AF_BUILT
// The prebuilt Arduino camera driver normally has CONFIG_CAMERA_AF_SUPPORT=n.
// Use the official Espressif OV5640 AF MCU firmware and SCCB command sequence
// directly in that case, instead of silently leaving the AF-capable lens off.
bool writeOv5640AfReg(sensor_t *sensor, uint16_t address, uint8_t value) {
  return sensor->set_reg && sensor->set_reg(sensor, address, 0xFF, value) >= 0;
}

bool readOv5640AfReg(sensor_t *sensor, uint16_t address, uint8_t *value) {
  if (!sensor->get_reg) return false;
  const int read = sensor->get_reg(sensor, address, 0xFF);
  if (read < 0) return false;
  *value = static_cast<uint8_t>(read);
  return true;
}

bool waitOv5640AfReg(sensor_t *sensor, uint16_t address, uint8_t expected,
  uint32_t timeoutMs) {
  const uint32_t started = millis();
  uint8_t current = 0;
  while (millis() - started < timeoutMs) {
    if (!readOv5640AfReg(sensor, address, &current)) return false;
    if (current == expected) return true;
    delay(5);
  }
  return false;
}

bool initOv5640AfWithSccb(sensor_t *sensor) {
  if (!sensor->set_reg || !sensor->get_reg ||
      !writeOv5640AfReg(sensor, 0x3000, 0x20)) return false;
  // Upload the OV5640 autofocus MCU program to the internal RAM at 0x8000.
  // It is independent of the ESP32's pixel clock / JPEG transfer pipeline.
  for (size_t i = 0; i < ov5640_af_firmware_size; ++i) {
    if (!writeOv5640AfReg(sensor, static_cast<uint16_t>(0x8000U + i),
        ov5640_af_firmware[i])) return false;
    if ((i & 63U) == 63U) delay(0); // feed scheduler during SCCB upload
  }
  for (uint16_t address = 0x3022; address <= 0x3028; ++address)
    if (!writeOv5640AfReg(sensor, address, 0)) return false;
  if (!writeOv5640AfReg(sensor, 0x3029, 0x7F) ||
      !writeOv5640AfReg(sensor, 0x3000, 0x00) ||
      !waitOv5640AfReg(sensor, 0x3029, 0x70, 4000)) return false;
  // Espressif ov5640_af.c: prepare AF MCU, then select continuous mode 0x04.
  return writeOv5640AfReg(sensor, 0x3022, 0x01) &&
    writeOv5640AfReg(sensor, 0x3022, 0x08) &&
    waitOv5640AfReg(sensor, 0x3023, 0x00, 2000) &&
    writeOv5640AfReg(sensor, 0x3023, 0x01) &&
    writeOv5640AfReg(sensor, 0x3022, 0x04) &&
    waitOv5640AfReg(sensor, 0x3023, 0x00, 2000);
}
#endif

void initOv5640Autofocus() {
  cameraAutofocusReady = false;
  cameraAutofocusState = "unsupported_sensor";
  sensor_t *sensor = esp_camera_sensor_get();
  if (!sensor || sensor->id.PID != OV5640_PID) return;
#if HH_OV5640_AF_BUILT
  if (!esp_camera_af_is_supported(sensor)) {
    cameraAutofocusState = "unsupported_sensor";
    Serial.println("[AF] OV5640 autofocus unavailable from camera driver");
    return;
  }
  esp_camera_af_config_t cfg = {};
  cfg.mode = ESP_CAMERA_AF_MODE_AUTO;  // Continuous AF while preview/capture runs.
  cfg.timeout_ms = 4000;
  const esp_err_t rc = esp_camera_af_init(sensor, &cfg);
  if (rc != ESP_OK) {
    cameraAutofocusState = "init_failed";
    Serial.printf("[AF] OV5640 autofocus initialization failed: 0x%X\n",
      static_cast<unsigned>(rc));
    return;
  }
  cameraAutofocusReady = true;
  cameraAutofocusState = "active";
  Serial.println("[AF] OV5640 continuous autofocus enabled");
#else
  if (!initOv5640AfWithSccb(sensor)) {
    cameraAutofocusState = "init_failed";
    Serial.println("[AF] SCCB autofocus MCU upload/start failed; "
      "verify OV5640 AF lens, power and ribbon cable");
    return;
  }
  cameraAutofocusReady = true;
  cameraAutofocusState = "active";
  Serial.println("[AF] OV5640 continuous AF enabled via SCCB firmware "
    "(Arduino driver AF was disabled)");
#endif
}

void waitForAutofocusBeforeCapture() {
#if HH_OV5640_AF_BUILT
  if (!cameraAutofocusReady) return;
  sensor_t *sensor = esp_camera_sensor_get();
  if (!sensor || sensor->id.PID != OV5640_PID) return;
  esp_camera_af_status_t focus = {};
  esp_err_t rc = esp_camera_af_get_status(sensor, &focus);
  // Continuous AF runs autonomously. Wait briefly only if the lens is moving;
  // an AF timeout must never reject an otherwise valid photo.
  if (rc == ESP_OK && focus.busy)
    rc = esp_camera_af_wait(sensor, 1200, &focus);
  if (rc == ESP_OK)
    Serial.printf("[AF] Before photo: focused=%d busy=%d raw=0x%02X\n",
      static_cast<int>(focus.focused), static_cast<int>(focus.busy), focus.raw);
  else
    Serial.printf("[AF] Status not ready: 0x%X (capture continues)\n",
      static_cast<unsigned>(rc));
#else
  if (!cameraAutofocusReady) return;
  sensor_t *sensor = esp_camera_sensor_get();
  if (!sensor || sensor->id.PID != OV5640_PID) return;
  uint8_t status = 0;
  if (!readOv5640AfReg(sensor, 0x3029, &status)) {
    Serial.println("[AF] Cannot read lens status (capture continues)");
    return;
  }
  const uint32_t started = millis();
  while (status != 0x70 && status != 0x10 && millis() - started < 1200) {
    delay(5);
    if (!readOv5640AfReg(sensor, 0x3029, &status)) break;
  }
  Serial.printf("[AF] Before photo: focused=%d raw=0x%02X\n",
    status == 0x10, status);
#endif
}

void sendCameraAdjustmentState() {
  sensor_t *sensor = esp_camera_sensor_get();
  if (!cameraReady || !sensor || sensor->id.PID != OV5640_PID) return;
  String state = "{\"type\":\"camera_settings\",\"values\":{";
  for (size_t i = 0; i < CAMERA_ADJUSTMENT_COUNT; ++i) {
    if (i) state += ",";
    state += "\"";
    state += CAMERA_ADJUSTMENTS[i].name;
    state += "\":";
    state += String(currentAdjustment(sensor, i));
  }
  state += "}}";
  ws.sendTXT(state);
}

void initCamera() {
  camera_config_t &cfg = cameraSettings;
  cfg = {};
  cfg.ledc_channel = LEDC_CHANNEL_0;
  cfg.ledc_timer = LEDC_TIMER_0;
  cfg.pin_pwdn = -1;
  cfg.pin_reset = -1;
  cfg.pin_xclk = 15;
  cfg.pin_sccb_sda = 4;
  cfg.pin_sccb_scl = 5;
  cfg.pin_d0 = 11;
  cfg.pin_d1 = 9;
  cfg.pin_d2 = 8;
  cfg.pin_d3 = 10;
  cfg.pin_d4 = 12;
  cfg.pin_d5 = 18;
  cfg.pin_d6 = 17;
  cfg.pin_d7 = 16;
  cfg.pin_vsync = 6;
  cfg.pin_href = 7;
  cfg.pin_pclk = 13;
  // User-selected 8 MHz XCLK. This can reduce sensor/DMA throughput but
  // does not change optical focus, pixel resolution or JPEG quality.
  cfg.xclk_freq_hz = 8000000;
  cfg.pixel_format = PIXFORMAT_JPEG;
  // Ask for the largest still resolution. esp_camera_init automatically
  // limits this to the detected sensor's own max (OV2640=2MP,
  // OV3660=3MP, OV5640=5MP); the frame buffer is sized accordingly.
  // Lower JPEG quality number means less compression / better details.
  cfg.frame_size = psramFound() ? FRAMESIZE_QSXGA : FRAMESIZE_SVGA;
  cfg.jpeg_quality = 8;
  cfg.fb_location = psramFound() ? CAMERA_FB_IN_PSRAM : CAMERA_FB_IN_DRAM;
  // Keep one frame updating in the background while one is available to
  // the app. Avoid the one-buffer path that times out after camera idles.
  // Resolution and JPEG quality remain unchanged.
  cfg.fb_count = psramFound() ? 2 : 1;
  cfg.grab_mode = psramFound() ? CAMERA_GRAB_LATEST : CAMERA_GRAB_WHEN_EMPTY;
  // A 4MB contiguous PSRAM JPEG buffer prevented driver recovery:
  // cam_dma_config: frame buffer malloc failed. The verified 5MP photo
  // was ~620KB; 2MB retains headroom without exhausting free PSRAM.
  if (psramFound()) cfg.jpeg_buffer_size = 2U * 1024U * 1024U;

  const esp_err_t result = esp_camera_init(&cfg);
  cameraReady = result == ESP_OK;
  if (cameraReady) {
    cameraError = "";
    sensor_t *sensor = esp_camera_sensor_get();
    if (sensor) {
      Serial.printf("[CAM] Sensor PID=0x%04X, frame size=%d, JPEG quality=8\n",
        sensor->id.PID, static_cast<int>(sensor->status.framesize));
    }
    applyOv5640ImageTuning();
    reapplyCameraAdjustmentOverrides();
    initOv5640Autofocus();
    Serial.println("[CAM] Camera ready (high quality JPEG)");
  } else {
    cameraAutofocusReady = false;
    cameraAutofocusState = "not_initialized";
    cameraError = "Camera init failed: 0x" + String(static_cast<uint32_t>(result), HEX);
    Serial.println("[CAM] " + cameraError);
    Serial.println("[CAM] Check camera ribbon cable and the exact board GPIO pinout.");
  }
}

// The camera driver can fail a reconfigure and leave cameraReady=false.
// Retrying only esp_camera_fb_get() would then permanently reject captures.
// Explicitly tear down the possibly half-initialized driver and reopen it
// with the SAME resolution, JPEG quality, buffer count and pin mapping.
bool reopenCameraAfterFailure() {
  const uint32_t now = millis();
  if (cameraReopenAttempted &&
      now - lastCameraReopenAt < CAMERA_REOPEN_COOLDOWN_MS) return false;
  cameraReopenAttempted = true;
  lastCameraReopenAt = now;
  Serial.printf("[CAM] Reopening camera after failure (free PSRAM=%u, largest=%u)\n",
    static_cast<unsigned>(ESP.getFreePsram()),
    static_cast<unsigned>(heap_caps_get_largest_free_block(MALLOC_CAP_SPIRAM)));
  const esp_err_t stop = esp_camera_deinit();
  cameraAutofocusReady = false;
  cameraAutofocusState = "not_initialized";
  if (stop != ESP_OK && stop != ESP_ERR_INVALID_STATE) {
    cameraReady = false;
    cameraError = "Camera deinit failed: 0x" + String(static_cast<uint32_t>(stop), HEX);
    Serial.println("[CAM] " + cameraError);
    return false;
  }
  delay(200);
  const esp_err_t start = esp_camera_init(&cameraSettings);
  cameraReady = start == ESP_OK;
  if (!cameraReady) {
    cameraError = "Camera reopen failed: 0x" + String(static_cast<uint32_t>(start), HEX);
    Serial.println("[CAM] " + cameraError);
    return false;
  }
  cameraError = "";
  applyOv5640ImageTuning();
  reapplyCameraAdjustmentOverrides();
  initOv5640Autofocus();
  Serial.println("[CAM] Camera driver reopened at unchanged resolution and JPEG quality");
  return true;
}

void sendCameraStatus() {
  String status = "{\"type\":\"ready\",\"name\":\"ESP32-S3 N16R8\",\"cameraReady\":";
  status += cameraReady ? "true" : "false";
  status += ",\"autofocus\":\"";
  status += cameraAutofocusState;
  status += "\"";
  if (!cameraReady) {
    status += ",\"cameraError\":\"";
    status += cameraError;
    status += "\"";
  }
  status += "}";
  ws.sendTXT(status);
}

// Host generates compact JSON messages, e.g.
// {"type":"capture","requestId":"xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"}
std::string jsonField(const std::string &message, const char *field) {
  const std::string needle = std::string("\"") + field + "\"";
  size_t pos = message.find(needle);
  if (pos == std::string::npos) return "";
  pos = message.find(':', pos + needle.length());
  if (pos == std::string::npos) return "";
  ++pos;
  while (pos < message.size() && message[pos] == ' ') ++pos;
  if (pos >= message.size() || message[pos++] != '"') return "";
  const size_t end = message.find('"', pos);
  if (end == std::string::npos || end - pos > 80) return "";
  const std::string result = message.substr(pos, end - pos);
  return result.find('\\') == std::string::npos ? result : "";
}

bool isRequestId(const std::string &id) {
  if (id.length() != 36) return false;
  for (size_t i = 0; i < id.length(); ++i) {
    const char c = id[i];
    const bool dash = (i == 8 || i == 13 || i == 18 || i == 23);
    if (dash ? c != '-' :
        !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') ||
          (c >= 'A' && c <= 'F'))) return false;
  }
  return true;
}

void sendCameraError(const std::string &requestId, const String &reason) {
  String response = "{\"type\":\"error\",\"requestId\":\"";
  response += requestId.c_str();
  response += "\",\"message\":\"";
  response += reason;
  response += "\"}";
  ws.sendTXT(response);
  Serial.println("[CAM] " + reason);
}

// Only numeric sensor telemetry is sent to the local Harness panel. It
// distinguishes an empty receive queue/long exposure from JPEG corruption
// and transfer failure, even when USB Serial Monitor is disconnected.
String captureSceneTelemetry() {
  String result = "q=";
  result += esp_camera_available_frames() ? "1" : "0";
  result += " psramKB=";
  result += String(ESP.getFreePsram() / 1024U);
  result += " largestKB=";
  result += String(heap_caps_get_largest_free_block(MALLOC_CAP_SPIRAM) / 1024U);
  result += " rssi=";
  result += String(WiFi.RSSI());
  sensor_t *sensor = esp_camera_sensor_get();
  if (!sensor || sensor->id.PID != OV5640_PID || !sensor->get_reg) return result;
  // OV5640 exposure is a 20-bit value, low 4 bits are fractions of a line.
  // These SCCB reads are a snapshot, not a synchronized measurement.
  const int e0 = sensor->get_reg(sensor, 0x3500, 0x0F);
  const int e1 = sensor->get_reg(sensor, 0x3501, 0xFF);
  const int e2 = sensor->get_reg(sensor, 0x3502, 0xFF);
  const int g0 = sensor->get_reg(sensor, 0x350A, 0x03);
  const int g1 = sensor->get_reg(sensor, 0x350B, 0xFF);
  if (e0 >= 0 && e1 >= 0 && e2 >= 0) {
    const uint32_t lines = ((static_cast<uint32_t>(e0) << 16) |
      (static_cast<uint32_t>(e1) << 8) | static_cast<uint32_t>(e2)) >> 4;
    result += " expLines=";
    result += String(lines);
  }
  if (g0 >= 0 && g1 >= 0) {
    const uint32_t gain = (static_cast<uint32_t>(g0) << 8) | static_cast<uint32_t>(g1);
    result += " gainX10=";
    result += String((gain * 10U) / 16U);
  }
  const int c0 = sensor->get_reg(sensor, 0x3A18, 0x03);
  const int c1 = sensor->get_reg(sensor, 0x3A19, 0xFF);
  if (c0 >= 0 && c1 >= 0) {
    result += " gainLimitX=";
    result += String(((((c0 & 0x03) << 8) | (c1 & 0xFF))) / 16);
  }
  return result;
}

void sendCaptureDiagnostic(const std::string &requestId, const String &diagnostic) {
  String report = "{\"type\":\"capture_diag\",\"requestId\":\"";
  report += requestId.c_str();
  report += "\",\"diagnostic\":\"";
  report += diagnostic;
  report += "\"}";
  ws.sendTXT(report);
  Serial.println("[CAM] " + diagnostic);
}

camera_fb_t *captureWithRecovery() {
  // Keep the OV5640 at its original full resolution and JPEG quality.
  camera_fb_t *frame = esp_camera_fb_get();
  if (frame) return frame;
  Serial.printf("[CAM] First fb_get returned null (PSRAM free=%u, largest=%u, WiFi RSSI=%d)\n",
    static_cast<unsigned>(ESP.getFreePsram()),
    static_cast<unsigned>(heap_caps_get_largest_free_block(MALLOC_CAP_SPIRAM)),
    WiFi.RSSI());

  // In one-buffer mode, recover buffers accidentally left checked out.
  // With two GRAB_LATEST buffers, the 15-second idle stress test showed
  // return_all() did not help; reconfiguring the stopped receiver did.
  if (cameraSettings.fb_count == 1) {
    Serial.println("[CAM] Null frame: returning outstanding camera buffers...");
    esp_camera_return_all();
    delay(100);
    frame = esp_camera_fb_get();
    if (frame) {
      Serial.println("[CAM] Recovered after return_all");
      return frame;
    }
  }

  // Use the driver's own reconfiguration API after a stalled capture.
  // Never change resolution or JPEG quality.
  Serial.println("[CAM] Reconfiguring capture pipeline at unchanged resolution...");
  const esp_err_t rc = esp_camera_reconfigure(&cameraSettings);
  cameraReady = rc == ESP_OK;
  if (!cameraReady) {
    cameraError = "Camera reconfigure failed: 0x" + String(static_cast<uint32_t>(rc), HEX);
    Serial.println("[CAM] " + cameraError);
    if (!reopenCameraAfterFailure()) return nullptr;
  }
  else {
    applyOv5640ImageTuning();
    reapplyCameraAdjustmentOverrides();
    initOv5640Autofocus();
  }
  for (uint8_t attempt = 1; attempt <= 2; ++attempt) {
    frame = esp_camera_fb_get();
    if (frame) {
      Serial.printf("[CAM] Frame recovered after reconfigure, attempt %u\n", attempt);
      return frame;
    }
    Serial.printf("[CAM] Reconfigured capture still unavailable, attempt %u/2\n", attempt);
    delay(100);
  }

  // Camera hardware was discovered, but a stalled OV5640 may have stopped
  // generating VSYNC entirely. Reset its registers through the official
  // sensor API, then restore JPEG, native resolution and quality exactly.
  sensor_t *sensor = esp_camera_sensor_get();
  if (sensor && sensor->reset && sensor->set_pixformat &&
      sensor->set_framesize && sensor->set_quality) {
    const int resetResult = sensor->reset(sensor);
    Serial.printf("[CAM] Sensor register reset result=%d\n", resetResult);
    if (resetResult == 0) {
      const int formatRc = sensor->set_pixformat(sensor, PIXFORMAT_JPEG);
      const int sizeRc = sensor->set_framesize(sensor, cameraSettings.frame_size);
      const int qualityRc = sensor->set_quality(sensor, cameraSettings.jpeg_quality);
      Serial.printf("[CAM] Sensor restore format=%d size=%d quality=%d\n",
        formatRc, sizeRc, qualityRc);
      if (formatRc == 0 && sizeRc == 0 && qualityRc == 0) {
        applyOv5640ImageTuning();
        reapplyCameraAdjustmentOverrides();
        initOv5640Autofocus();
        delay(250);
        frame = esp_camera_fb_get();
        if (frame) {
          Serial.println("[CAM] Recovered after OV5640 register reset");
          return frame;
        }
      }
    }
  }
  // The receiver may remain stopped even after a register reset. One
  // bounded driver reopen is preferable to rejecting all later captures.
  if (reopenCameraAfterFailure()) {
    frame = esp_camera_fb_get();
    if (frame) {
      Serial.println("[CAM] Frame recovered after camera driver reopen");
      return frame;
    }
    Serial.println("[CAM] Frame still unavailable after camera driver reopen");
  }
  return nullptr;
}

void releaseTransfer() {
  if (transfer.jpeg) heap_caps_free(transfer.jpeg);
  transfer = ImageTransfer{};
}

bool sendNextBatch() {
  if (!transfer.jpeg || transfer.sent >= transfer.len) return false;
  // The peer has acknowledged all previous bytes before another batch starts.
  // TCP keeps each 8KB WebSocket write ordered and reliable within the batch.
  const size_t remaining = transfer.len - transfer.sent;
  const size_t batchBytes = remaining < JPEG_ACK_BYTES ? remaining : JPEG_ACK_BYTES;
  const size_t batchEnd = transfer.sent + batchBytes;
  while (transfer.sent < batchEnd) {
    const size_t left = batchEnd - transfer.sent;
    const size_t count = left < JPEG_CHUNK_BYTES ? left : JPEG_CHUNK_BYTES;
    if (!ws.sendBIN(transfer.jpeg + transfer.sent, count)) {
      Serial.printf("[CAM] Chunk write failed at byte %u/%u\n",
        static_cast<unsigned>(transfer.sent), static_cast<unsigned>(transfer.len));
      releaseTransfer();
      ws.disconnect();
      return false;
    }
    transfer.sent += count;
    delay(0);
  }
  transfer.sentAt = millis();
  return true;
}

void captureAndSend(const std::string &requestId) {
  if (transfer.jpeg) {
    sendCameraError(requestId, "Camera dang truyen anh truoc");
    return;
  }
  if (!cameraReady) {
    if (!reopenCameraAfterFailure()) {
      sendCameraStatus();
      sendCameraError(requestId, cameraError.length() ? cameraError : "Camera unavailable (reopen cooldown)");
      return;
    }
    sendCameraStatus();
  }
  const uint32_t startedAt = millis();
  Serial.println("[CAM] Capturing...");
  waitForAutofocusBeforeCapture();
  const String initialTelemetry = captureSceneTelemetry();
  sendCaptureDiagnostic(requestId, "before " + initialTelemetry);
  camera_fb_t *frame = captureWithRecovery();
  if (!frame) {
    if (!cameraReady) sendCameraStatus();
    const String failure = cameraError.length() ? cameraError :
      "frame-null after recovery";
    sendCameraError(requestId, failure + " elapsedMs=" +
      String(millis() - startedAt) + " " + initialTelemetry);
    return;
  }
  const bool valid = frame->format == PIXFORMAT_JPEG && frame->len >= 4 &&
    frame->len <= (5U * 1024U * 1024U) &&
    frame->buf[0] == 0xFF && frame->buf[1] == 0xD8 &&
    frame->buf[frame->len - 2] == 0xFF && frame->buf[frame->len - 1] == 0xD9;
  if (!valid) {
    const size_t invalidLen = frame->len;
    const int invalidFormat = static_cast<int>(frame->format);
    esp_camera_fb_return(frame);
    sendCameraError(requestId, "JPEG invalid len=" + String(invalidLen) +
      " fmt=" + String(invalidFormat) + " elapsedMs=" + String(millis() - startedAt));
    return;
  }

  // Never hold the only camera frame buffer throughout a Wi-Fi upload.
  // Copy the high-quality JPEG into PSRAM, then immediately return the
  // DMA buffer to the camera driver before WebSocket transmission starts.
  const size_t jpegLen = frame->len;
  const uint16_t width = static_cast<uint16_t>(frame->width);
  const uint16_t height = static_cast<uint16_t>(frame->height);
  uint8_t *jpegCopy = static_cast<uint8_t *>(
    heap_caps_malloc(jpegLen, MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT));
  if (!jpegCopy) {
    esp_camera_fb_return(frame);
    sendCameraError(requestId, "Khong du PSRAM de luu anh JPEG");
    return;
  }
  memcpy(jpegCopy, frame->buf, jpegLen);
  esp_camera_fb_return(frame);

  String meta = "{\"type\":\"image\",\"requestId\":\"";
  meta += requestId.c_str();
  meta += "\",\"contentType\":\"image/jpeg\",\"ackBytes\":";
  meta += String(JPEG_ACK_BYTES);
  meta += ",\"size\":";
  meta += String(jpegLen);
  meta += ",\"diagnostic\":\"jpegBytes=";
  meta += String(jpegLen);
  meta += " elapsedMs=";
  meta += String(millis() - startedAt);
  meta += " ";
  meta += initialTelemetry;
  meta += "\"";
  meta += "}";
  Serial.printf("[CAM] JPEG ready %ux%u bytes=%u captureAndCopyMs=%lu\n",
    static_cast<unsigned>(width), static_cast<unsigned>(height),
    static_cast<unsigned>(jpegLen), static_cast<unsigned long>(millis() - startedAt));
  transfer.jpeg = jpegCopy;
  transfer.len = jpegLen;
  transfer.width = width;
  transfer.height = height;
  transfer.requestId = requestId;
  transfer.transferStartedAt = millis();
  if (!ws.sendTXT(meta) || !sendNextBatch()) {
    releaseTransfer();
    ws.disconnect();
  }
}

void onWebSocket(WStype_t event, uint8_t *data, size_t size) {
  switch (event) {
    case WStype_CONNECTED: {
      Serial.println("[WS] Connected to Harness");
      sendCameraStatus();
      sendCameraAdjustmentState();
      ws.sendTXT("{\"type\":\"preview_status\",\"supported\":true}");
      break;
    }
    case WStype_DISCONNECTED:
      stopWifiPreview();
      releaseTransfer();
      Serial.println("[WS] Disconnected, reconnecting automatically");
      break;
    case WStype_TEXT: {
      if (!data || size == 0 || size > 512) break;
      const std::string json(reinterpret_cast<const char *>(data), size);
      const std::string kind = jsonField(json, "type");
      const std::string requestId = jsonField(json, "requestId");
      if (kind == "capture" && isRequestId(requestId)) {
        captureAndSend(requestId);
      } else if (kind == "preview_start") {
        startWifiPreview();
        ws.sendTXT(wifiPreviewEnabled ?
          "{\"type\":\"preview_status\",\"supported\":true,\"enabled\":true}" :
          "{\"type\":\"preview_status\",\"supported\":true,\"enabled\":false}");
      } else if (kind == "preview_stop") {
        stopWifiPreview();
        ws.sendTXT("{\"type\":\"preview_status\",\"supported\":true,\"enabled\":false}");
      } else if (kind == "camera_control" && isRequestId(requestId)) {
        const std::string name = jsonField(json, "name");
        const int index = adjustmentIndex(name);
        int value = 0;
        bool parsed = false;
        const size_t at = json.find("\"value\"");
        if (at != std::string::npos) {
          const size_t colon = json.find(':', at + 7);
          if (colon != std::string::npos) {
            const char *start = json.c_str() + colon + 1;
            char *end = nullptr;
            const long number = strtol(start, &end, 10);
            while (*end == ' ') ++end;
            if (end != start && (*end == ',' || *end == '}') &&
                number >= -32768 && number <= 32767) {
              value = static_cast<int>(number);
              parsed = true;
            }
          }
        }
        bool ok = parsed && index >= 0 && cameraReady && !transfer.jpeg &&
          value >= CAMERA_ADJUSTMENTS[index < 0 ? 0 : index].minValue &&
          value <= CAMERA_ADJUSTMENTS[index < 0 ? 0 : index].maxValue;
        if (ok) {
          sensor_t *sensor = esp_camera_sensor_get();
          ok = applyCameraAdjustment(sensor, static_cast<size_t>(index), value) == 0;
          if (ok) {
            adjustmentValues[index] = value;
            adjustmentOverridden[index] = true;
          }
        }
        String reply = "{\"type\":\"camera_control_ack\",\"requestId\":\"";
        reply += requestId.c_str();
        reply += "\",\"ok\":";
        reply += ok ? "true" : "false";
        reply += "}";
        ws.sendTXT(reply);
        if (ok) {
          Serial.printf("[ISP] Control %s=%d\n", name.c_str(), value);
          sendCameraAdjustmentState();
        }
      } else if (transfer.jpeg && requestId == transfer.requestId) {
        if (kind == "image_chunk_ack") {
          const std::string offsetKey = "\"received\"";
          const size_t keyAt = json.find(offsetKey);
          if (keyAt == std::string::npos) break;
          const size_t colon = json.find(':', keyAt + offsetKey.length());
          if (colon == std::string::npos) break;
          const size_t received = strtoul(json.c_str() + colon + 1, nullptr, 10);
          if (received != transfer.sent || received <= transfer.acked ||
              received >= transfer.len) {
            Serial.printf("[CAM] Unexpected ACK offset: %u\n", static_cast<unsigned>(received));
            break;
          }
          transfer.acked = received;
          sendNextBatch();
        } else if (kind == "image_ack" && transfer.sent == transfer.len) {
          const uint32_t transferMs = millis() - transfer.transferStartedAt;
          Serial.printf("[CAM] JPEG delivered %ux%u bytes=%u transferMs=%lu throughputKBps=%lu\n",
            static_cast<unsigned>(transfer.width),
            static_cast<unsigned>(transfer.height),
            static_cast<unsigned>(transfer.len),
            static_cast<unsigned long>(transferMs),
            static_cast<unsigned long>((1000ULL * transfer.len / 1024U) /
              (transferMs ? transferMs : 1)));
          releaseTransfer();
        }
      }
      break;
    }
    default:
      break;
  }
}

void connectWiFi() {
  WiFi.mode(WIFI_STA);
  WiFi.setSleep(false);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_NAME, WIFI_PASSWORD);
  lastWifiAttempt = millis();
  Serial.print("[WiFi] Connecting to ");
  Serial.println(WIFI_NAME);
}

void setup() {
  Serial.begin(USB_PREVIEW_BAUD);
  delay(800);
  Serial.println("\n=== HH Camera LAN ===");
  CameraTft::begin();
  Serial.printf("[MEM] Flash: %uMB, PSRAM: %uMB\n",
    ESP.getFlashChipSize() / 1048576, ESP.getPsramSize() / 1048576);
  // ESP32-S3: initialize the camera only AFTER the Wi-Fi STA is up.
  // The bundled camera driver can leave GDMA frozen when Wi-Fi starts
  // after camera init (the first queued JPEG works, later ones time out).
  connectWiFi();
}

void loop() {
  readPreviewCommands();
  if (WiFi.status() != WL_CONNECTED) {
    if (wsStarted) {
      ws.disconnect();
      wsStarted = false;
    }
    // Do not repeatedly call WiFi.begin() while STA is still connecting.
    if (millis() - lastWifiAttempt > 20000) {
      WiFi.disconnect();
      connectWiFi();
    }
    delay(10);
    return;
  }
  if (!wsStarted) {
    Serial.print("[WiFi] Connected. ESP IP: ");
    Serial.println(WiFi.localIP());
    if (!cameraInitialized) {
      delay(400); // let Wi-Fi STA finish configuring GDMA/peripherals
      initCamera();
      cameraInitialized = true;
    }
    Serial.printf("[WS] Connecting to %s:%u\n", PC_IP, PC_PORT);
    ws.begin(PC_IP, PC_PORT, "/device");
    ws.onEvent(onWebSocket);
    ws.setReconnectInterval(4000);
    ws.enableHeartbeat(15000, 3000, 2);
    wsStarted = true;
  }
  ws.loop();
  if (transfer.jpeg && millis() - transfer.sentAt > CHUNK_ACK_TIMEOUT_MS) {
    Serial.printf("[CAM] ACK timeout after byte %u/%u\n",
      static_cast<unsigned>(transfer.sent), static_cast<unsigned>(transfer.len));
    releaseTransfer();
    ws.disconnect();
  }
  pumpWifiPreview();
  pumpUsbPreview();
  pumpTftPreview();
  delay(2);
}
