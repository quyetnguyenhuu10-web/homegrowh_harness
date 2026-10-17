#pragma once

#include "native_error.shared_leaf.h"

#include <cstdint>
#include <string>
#include <vector>

namespace computer_use_v2::detail::windows
{
    struct NativeWindow
    {
        std::uint64_t handle = 0;
        std::uint32_t process_id = 0;
        std::string title;
        std::string class_name;
        bool visible = false;
        bool foreground = false;
    };

    NativeResult<std::vector<NativeWindow>> enumerate_windows(bool visible_only);
}
