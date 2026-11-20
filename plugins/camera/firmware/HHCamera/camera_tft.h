#pragma once

#include <stdint.h>

// 1.8-inch 128x160 ST7735 SPI screen (landscape 160x128).
// The display is write-only: begin() means SPI was configured, not that
// a physically connected panel was detected.
namespace CameraTft {
bool begin();
bool ready();
void draw320x240(const uint8_t *rgb565LittleEndian);
void draw160x120(const uint8_t *rgb565LittleEndian);
}
