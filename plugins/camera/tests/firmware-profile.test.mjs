import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"

test("OV5640 firmware boots with a neutral GitHub-driver-aligned colour profile", async () => {
  const firmware = await readFile(new URL("../firmware/HHCamera/HHCamera.ino", import.meta.url), "utf8")
  const profile = firmware.match(/void applyOv5640ImageTuning\(\) \{([\s\S]*?)\n\}\n\nint adjustmentIndex/)?.[1]
  assert.ok(profile, "OV5640 ISP initialization must exist")
  for (const [name, value] of [
    ["whitebal", 1], ["wb_mode", 0], ["awb_gain", 1],
    ["special_effect", 0], ["colorbar", 0],
    ["gain_ctrl", 1], ["exposure_ctrl", 1], ["ae_level", "OV5640_AE_LEVEL"],
    ["bpc", 1], ["wpc", 1], ["raw_gma", 1], ["dcw", 1], ["lenc", 1],
  ]) {
    assert.ok(profile.includes(`set("${name}", sensor->set_${name}, ${value});`),
      `Missing OV5640 neutral setting: ${name}=${value}`)
  }
  assert.doesNotMatch(profile, /set\("(?:saturation|sharpness|denoise)"/,
    "Preserve the sensor driver's own chroma/sharpening/denoise values")
  assert.match(firmware, /OV5640_MAX_AUTO_GAIN = 0x0100;/)
  assert.match(firmware, /OV5640_AE_LEVEL = 0;/)
  assert.match(firmware, /cfg\.pixel_format = PIXFORMAT_JPEG;/)
  assert.match(firmware, /cfg\.frame_size = psramFound\(\) \? FRAMESIZE_QSXGA/)
  assert.match(firmware, /cfg\.jpeg_quality = 8;/)
})

test("Wi-Fi live MJPEG corrects RGB565 byte order without touching still JPEG or USB preview", async () => {
  const firmware = await readFile(new URL("../firmware/HHCamera/HHCamera.ino", import.meta.url), "utf8")
  const wifi = firmware.match(/void pumpWifiPreview\(\) \{([\s\S]*?)\n\}\n\nvoid applyOv5640ImageTuning/)?.[1]
  const usb = firmware.match(/void pumpUsbPreview\(\) \{([\s\S]*?)\n\}\n\nvoid pumpWifiPreview/)?.[1]
  const still = firmware.match(/void captureAndSend\(const std::string &requestId\) \{([\s\S]*?)\n\}\n/)?.[1]
  assert.ok(wifi && usb && still, "Camera capture and both preview paths must exist")
  const decodeAt = wifi.indexOf("jpg2rgb565(frame->buf")
  const swapAt = wifi.indexOf("wifiPreviewDecoded[i] = wifiPreviewDecoded[i + 1];")
  const finishSwapAt = wifi.indexOf("wifiPreviewDecoded[i + 1] = low;")
  const encodeAt = wifi.indexOf("if (!fmt2jpg(wifiPreviewDecoded")
  assert.ok(decodeAt >= 0 && decodeAt < swapAt && swapAt < finishSwapAt &&
    finishSwapAt < encodeAt, "Swap each decoded little-endian pixel before re-encoding")
  assert.match(wifi, /for \(size_t i = 0; i < PREVIEW_RGB565_BYTES; i \+= 2\)/)
  assert.match(wifi, /PIXFORMAT_RGB565, 72, &thumbnail, &bytes/)
  assert.doesNotMatch(usb, /wifiPreviewDecoded|PREVIEW_RGB565_BYTES/,
    "USB LCD pixels must retain their native byte order")
  assert.match(still, /memcpy\(jpegCopy, frame->buf, jpegLen\)/,
    "Still photos must continue to transfer the original sensor JPEG")

  // Known RGB565 little-endian pixels from esp_jpeg: red, green, blue.
  const littleEndian = Uint8Array.from([0x00, 0xf8, 0xe0, 0x07, 0x1f, 0x00])
  for (let i = 0; i < littleEndian.length; i += 2) {
    const low = littleEndian[i]
    littleEndian[i] = littleEndian[i + 1]
    littleEndian[i + 1] = low
  }
  assert.deepEqual([...littleEndian], [0xf8, 0x00, 0x07, 0xe0, 0x00, 0x1f],
    "fmt2jpg expects RGB565 MSB-first")
})

test("ST7735 hardware LCD previews camera frames with the wired SPI pins", async () => {
  const firmware = await readFile(new URL("../firmware/HHCamera/HHCamera.ino", import.meta.url), "utf8")
  const lcd = await readFile(new URL("../firmware/HHCamera/camera_tft.cpp", import.meta.url), "utf8")
  const wireMap = [
    ["TFT_CS", 1], ["TFT_RST", 42], ["TFT_DC", 2],
    ["TFT_MOSI", 21], ["TFT_SCK", 14],
  ]
  for (const [pin, number] of wireMap)
    assert.match(lcd, new RegExp(`constexpr int ${pin} = ${number};`))
  const cameraPins = [...firmware.matchAll(/cfg\.pin_(?:xclk|sccb_sda|sccb_scl|d[0-7]|vsync|href|pclk) = (\d+);/g)]
    .map((match) => Number(match[1]))
  assert.ok(cameraPins.length >= 13)
  for (const [, pin] of wireMap)
    assert.ok(!cameraPins.includes(pin), `LCD pin ${pin} conflicts with the camera`)
  assert.match(lcd, /SPI\.begin\(TFT_SCK, -1, TFT_MOSI, TFT_CS\)/)
  assert.match(lcd, /SPI\.writeBytes\(row, sizeof\(row\)\)/)
  assert.match(lcd, /row\[2 \* x\] = pixel\[1\];[\s\S]*?row\[2 \* x \+ 1\] = pixel\[0\];/,
    "ST7735 transmits MSB-first RGB565, unlike the decoder's little-endian pixels")
  assert.match(lcd, /void draw320x240\([\s\S]*?pixels\(rgb565LittleEndian, 320, 2\)/)
  assert.match(lcd, /void draw160x120\([\s\S]*?pixels\(rgb565LittleEndian, 160, 1\)/)
  const wifi = firmware.match(/void pumpWifiPreview\(\) \{([\s\S]*?)\n\}\n\nvoid pumpTftPreview/)?.[1]
  assert.ok(wifi && wifi.indexOf("CameraTft::draw320x240(wifiPreviewDecoded)") >
    wifi.indexOf("jpg2rgb565(frame->buf")
    && wifi.indexOf("CameraTft::draw320x240(wifiPreviewDecoded)") <
    wifi.indexOf("wifiPreviewDecoded[i] = wifiPreviewDecoded[i + 1]"),
    "Draw LCD before swapping RGB565 bytes for the browser")
  assert.match(firmware, /CameraTft::draw160x120\(previewPixels\)/)
  const standalone = firmware.match(/void pumpTftPreview\(\) \{([\s\S]*?)\n\}\n\nvoid applyOv5640ImageTuning/)?.[1]
  assert.ok(standalone)
  assert.match(standalone, /!cameraReady \|\| transfer\.jpeg/)
  assert.match(standalone, /wifiPreviewEnabled \|\| previewEnabled/)
  assert.ok(standalone.indexOf("esp_camera_fb_return(frame)") <
    standalone.indexOf("CameraTft::draw320x240(tftDecoded)"),
    "Return the camera frame before writing pixels over SPI")
  assert.match(firmware, /CameraTft::begin\(\)/)
  assert.match(firmware, /pumpWifiPreview\(\);\s*pumpUsbPreview\(\);\s*pumpTftPreview\(\)/)
})

test("8 MHz OV5640 XCLK and AF AUTO are restored after all camera resets", async () => {
  const firmware = await readFile(new URL("../firmware/HHCamera/HHCamera.ino", import.meta.url), "utf8")
  assert.match(firmware, /cfg\.xclk_freq_hz = 8000000;/)
  assert.match(firmware, /defined\(CONFIG_CAMERA_AF_SUPPORT\) && CONFIG_CAMERA_AF_SUPPORT/)
  assert.match(firmware, /__has_include\("esp_camera_af.h"\)/)
  assert.match(firmware, /cfg\.mode = ESP_CAMERA_AF_MODE_AUTO;/)
  assert.match(firmware, /esp_camera_af_init\(sensor, &cfg\)/)
  assert.match(firmware, /#if !HH_OV5640_AF_BUILT[\s\S]*?initOv5640AfWithSccb/,
    "Prebuilt Arduino drivers must load the OV5640 AF program via SCCB")
  for (const address of ["0x3000", "0x8000", "0x3022", "0x3023", "0x3029"])
    assert.ok(firmware.includes(address), "Missing AF register " + address)
  assert.match(firmware, /writeOv5640AfReg\(sensor, 0x3022, 0x04\)/,
    "Start OV5640 AF in continuous mode")
  assert.match(firmware, /cameraAutofocusState = "init_failed"/)
  assert.match(firmware, /esp_camera_af_wait\(sensor, 1200, &focus\)/)
  for (const fragment of [
    "applyOv5640ImageTuning();\n    reapplyCameraAdjustmentOverrides();\n    initOv5640Autofocus();",
    "applyOv5640ImageTuning();\n  reapplyCameraAdjustmentOverrides();\n  initOv5640Autofocus();",
    "applyOv5640ImageTuning();\n        reapplyCameraAdjustmentOverrides();\n        initOv5640Autofocus();",
  ]) assert.ok(firmware.includes(fragment), "AF must restart after init/driver reopen/reconfigure/sensor reset")
  assert.match(firmware, /waitForAutofocusBeforeCapture\(\);/)
  assert.match(firmware, /status \+= cameraAutofocusState;/)
  const payload = await readFile(new URL("../firmware/HHCamera/ov5640_af_firmware.cpp", import.meta.url), "utf8")
  assert.ok([...payload.matchAll(/0x[0-9a-f]{2}/gi)].length > 3000,
    "OV5640 AF MCU firmware payload must be bundled for Arduino fallback")
  const header = await readFile(new URL("../firmware/HHCamera/ov5640_af_firmware.h", import.meta.url), "utf8")
  assert.match(header, /extern const uint8_t ov5640_af_firmware\[\];/)
  assert.match(header, /extern const size_t ov5640_af_firmware_size;/)
  assert.doesNotMatch(header, /static const uint8_t ov5640_af_firmware\[\]/)
  assert.match(payload, /const size_t ov5640_af_firmware_size = sizeof\(ov5640_af_firmware\);/)
})
