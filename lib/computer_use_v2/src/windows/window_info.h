#pragma once

#include "native_error.shared_leaf.h"

#include <cstdint>
#include <string>

namespace computer_use_v2::detail::windows
{
    struct NativeWindowInfo
    {
        std::uint64_t handle = 0;
        std::uint32_t process_id = 0;
        std::string title;
        std::string class_name;
        bool visible = false;
        bool foreground = false;
        std::int32_t x = 0;
        std::int32_t y = 0;
        std::int32_t width = 0;
        std::int32_t height = 0;
        bool minimized = false;
        bool maximized = false;
    };

    NativeResult<NativeWindowInfo> read_window_info(std::uint64_t handle);
}
