#pragma once

#include "native_error.shared_leaf.h"

#include <cstdint>

namespace computer_use_v2::detail::windows
{
    NativeOperationResult move_cursor_smooth(std::int32_t x, std::int32_t y);
}
