#pragma once

#include "native_error.shared_leaf.h"

#include <cstdint>

namespace computer_use_v2::detail::windows
{
    NativeOperationResult pin_window(std::uint64_t handle);
}
