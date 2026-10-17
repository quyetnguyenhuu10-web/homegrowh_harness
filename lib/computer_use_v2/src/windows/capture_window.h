#pragma once

#include "native_error.shared_leaf.h"
#include "window_capture.shared_leaf.h"

#include <cstdint>

namespace computer_use_v2::detail::windows
{
    NativeResult<WindowCapture> capture_window_pixels(std::uint64_t window);
}
