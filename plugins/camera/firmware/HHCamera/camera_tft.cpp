#include "camera_tft.h"

#include <Arduino.h>
#include <SPI.h>

namespace {

// Matches the wiring used for this ESP32-S3 camera:
// screen CS -> IO1; RESET -> IO42; A0/DC -> IO2;
// SDA/MOSI -> IO21; SCK -> IO14; VCC/LED -> 3V3; GND -> GND.
constexpr int TFT_CS = 1;
constexpr int TFT_RST = 42;
constexpr int TFT_DC = 2;
constexpr int TFT_MOSI = 21;
constexpr int TFT_SCK = 14;
constexpr uint32_t TFT_SPI_HZ = 8000000; // Conservative for jumper-wire prototype.
constexpr uint16_t TFT_WIDTH = 160;
constexpr uint16_t TFT_HEIGHT = 128;
constexpr uint16_t IMAGE_HEIGHT = 120;
constexpr uint16_t IMAGE_TOP = (TFT_HEIGHT - IMAGE_HEIGHT) / 2;
constexpr uint8_t ST7735_CASET = 0x2A;
constexpr uint8_t ST7735_RASET = 0x2B;
constexpr uint8_t ST7735_RAMWR = 0x2C;
bool initialized = false;

void command(uint8_t op, const uint8_t *args = nullptr, size_t argCount = 0) {
  SPI.beginTransaction(SPISettings(TFT_SPI_HZ, MSBFIRST, SPI_MODE0));
  digitalWrite(TFT_CS, LOW);
  digitalWrite(TFT_DC, LOW);
  SPI.transfer(op);
  if (argCount) {
    digitalWrite(TFT_DC, HIGH);
    SPI.writeBytes(args, argCount);
  }
  digitalWrite(TFT_CS, HIGH);
  SPI.endTransaction();
}

void window(uint16_t x0, uint16_t y0, uint16_t x1, uint16_t y1) {
  const uint8_t cols[] = {0, static_cast<uint8_t>(x0),
                          0, static_cast<uint8_t>(x1)};
  const uint8_t rows[] = {0, static_cast<uint8_t>(y0),
                          0, static_cast<uint8_t>(y1)};
  command(ST7735_CASET, cols, sizeof(cols));
  command(ST7735_RASET, rows, sizeof(rows));
}

// After setting RAMWR, send one rectangle in a single SPI transaction.
// The camera decoder uses little-endian RGB565; ST7735 needs high byte first.
void pixels(const uint8_t *source, uint16_t sourceWidth, uint8_t step) {
  if (!initialized || !source) return;
  window(0, IMAGE_TOP, TFT_WIDTH - 1, IMAGE_TOP + IMAGE_HEIGHT - 1);
  uint8_t row[TFT_WIDTH * 2];
  SPI.beginTransaction(SPISettings(TFT_SPI_HZ, MSBFIRST, SPI_MODE0));
  digitalWrite(TFT_CS, LOW);
  digitalWrite(TFT_DC, LOW);
  SPI.transfer(ST7735_RAMWR);
  digitalWrite(TFT_DC, HIGH);
  for (uint16_t y = 0; y < IMAGE_HEIGHT; ++y) {
    const uint8_t *sourceRow = source +
      (static_cast<size_t>(y) * step * sourceWidth * 2);
    for (uint16_t x = 0; x < TFT_WIDTH; ++x) {
      const uint8_t *pixel = sourceRow + (static_cast<size_t>(x) * step * 2);
      row[2 * x] = pixel[1];
      row[2 * x + 1] = pixel[0];
    }
    SPI.writeBytes(row, sizeof(row));
  }
  digitalWrite(TFT_CS, HIGH);
  SPI.endTransaction();
}

void clearScreen() {
  window(0, 0, TFT_WIDTH - 1, TFT_HEIGHT - 1);
  uint8_t black[TFT_WIDTH * 2] = {};
  SPI.beginTransaction(SPISettings(TFT_SPI_HZ, MSBFIRST, SPI_MODE0));
  digitalWrite(TFT_CS, LOW);
  digitalWrite(TFT_DC, LOW);
  SPI.transfer(ST7735_RAMWR);
  digitalWrite(TFT_DC, HIGH);
  for (uint16_t y = 0; y < TFT_HEIGHT; ++y)
    SPI.writeBytes(black, sizeof(black));
  digitalWrite(TFT_CS, HIGH);
  SPI.endTransaction();
}
} // namespace

namespace CameraTft {
bool begin() {
  pinMode(TFT_CS, OUTPUT);
  pinMode(TFT_DC, OUTPUT);
  pinMode(TFT_RST, OUTPUT);
  digitalWrite(TFT_CS, HIGH);
  digitalWrite(TFT_DC, HIGH);
  digitalWrite(TFT_RST, HIGH);
  SPI.begin(TFT_SCK, -1, TFT_MOSI, TFT_CS);

  digitalWrite(TFT_RST, LOW);
  delay(20);
  digitalWrite(TFT_RST, HIGH);
  delay(120);
  command(0x01); // Software reset
  delay(150);
  command(0x11); // Sleep out
  delay(120);
  const uint8_t frameRate[] = {0x01, 0x2C, 0x2D};
  command(0xB1, frameRate, sizeof(frameRate));
  command(0xB2, frameRate, sizeof(frameRate));
  const uint8_t idleFrameRate[] = {0x01, 0x2C, 0x2D, 0x01, 0x2C, 0x2D};
  command(0xB3, idleFrameRate, sizeof(idleFrameRate));
  const uint8_t inversionControl[] = {0x07};
  command(0xB4, inversionControl, sizeof(inversionControl));
  const uint8_t power1[] = {0xA2, 0x02, 0x84};
  const uint8_t power2[] = {0xC5};
  const uint8_t power3[] = {0x0A, 0x00};
  const uint8_t power4[] = {0x8A, 0x2A};
  const uint8_t power5[] = {0x8A, 0xEE};
  const uint8_t vcom[] = {0x0E};
  command(0xC0, power1, sizeof(power1));
  command(0xC1, power2, sizeof(power2));
  command(0xC2, power3, sizeof(power3));
  command(0xC3, power4, sizeof(power4));
  command(0xC4, power5, sizeof(power5));
  command(0xC5, vcom, sizeof(vcom));
  const uint8_t pixelFormat[] = {0x05}; // RGB565, 16 bits per pixel
  command(0x3A, pixelFormat, sizeof(pixelFormat));
  const uint8_t landscapeBgr[] = {0x68}; // MX | MV | BGR: 160x128
  command(0x36, landscapeBgr, sizeof(landscapeBgr));
  command(0x13); // Normal display mode
  delay(10);
  command(0x29); // Display on
  delay(100);
  initialized = true;
  clearScreen();
  Serial.println("[TFT] ST7735 SPI configured 160x128 (not hardware-verified)");
  return true;
}

bool ready() { return initialized; }

void draw320x240(const uint8_t *rgb565LittleEndian) {
  pixels(rgb565LittleEndian, 320, 2);
}

void draw160x120(const uint8_t *rgb565LittleEndian) {
  pixels(rgb565LittleEndian, 160, 1);
}
} // namespace CameraTft
