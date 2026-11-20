#pragma once

// @shared-leaf-reason: Provides uncompressed raw window pixel buffer struct shared between capture and PNG encoding leaves.
// @shared-leaf-alternatives: Moving struct to public header would expose private GDI BitBlt layout to public consumers.

#include <cstdint>
#include <vector>

namespace computer_use_v2::detail::windows
{
    // Stable transport between the independent capture and PNG leaves.
    // Pixels are top-down 32-bit BGRX in physical window dimensions.
    struct WindowCapture
    {
        // Screen-space physical-pixel origin used by the BitBlt capture.
        std::int32_t screen_x = 0;
        std::int32_t screen_y = 0;
        std::uint32_t width = 0;
        std::uint32_t height = 0;
        std::vector<std::uint8_t> pixels;
    };
}
