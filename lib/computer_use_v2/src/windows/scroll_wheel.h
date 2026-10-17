#pragma once
#include "native_error.shared_leaf.h"
#include <cstdint>
#include <vector>

namespace computer_use_v2::detail::windows
{
    // Split logical wheel displacement into hardware-sized detents. One
    // SendInput event with a huge mouseData is not equivalent to many notches
    // in apps that coalesce or clamp wheel events.
    std::vector<std::int32_t> wheel_pulses(std::int32_t delta);
    NativeOperationResult scroll_wheel(std::int32_t delta);
}
