#pragma once

#include "native_error.shared_leaf.h"

#include <cstdint>

namespace computer_use_v2::detail::windows
{
    struct NativeCursor
    {
        std::int32_t screen_x = 0;
        std::int32_t screen_y = 0;
        bool visible = false;
    };

    // Snapshot the physical cursor hotspot and visibility in one leaf.
    NativeResult<NativeCursor> read_cursor();
}
