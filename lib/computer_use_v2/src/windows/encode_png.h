#pragma once

#include "native_error.shared_leaf.h"
#include "window_capture.shared_leaf.h"

#include <cstdint>
#include <vector>

namespace computer_use_v2::detail::windows
{
    NativeResult<std::vector<std::uint8_t>> encode_png(const WindowCapture& capture);
}
