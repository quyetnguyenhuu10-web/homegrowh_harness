#pragma once

#include "native_error.shared_leaf.h"

#include <cstdint>
#include <string>
#include <vector>

namespace computer_use_v2::detail::windows
{
    struct NativeElementRef
    {
        std::uint64_t window = 0;
        std::uint32_t process_id = 0;
        std::vector<std::uint32_t> path;
        std::vector<std::int32_t> runtime_id;
        std::string automation_id;
        std::string name;
        std::string class_name;
        std::int32_t control_type = 0;
    };

    struct NativeElement
    {
        std::uint32_t index = 0;
        std::uint32_t depth = 0;
        NativeElementRef reference;
        std::string localized_control_type;
        bool enabled = false;
        bool offscreen = false;
    };

    struct NativeInspection
    {
        std::vector<NativeElement> elements;
        bool truncated = false;
    };

    NativeResult<NativeInspection> scan_window_elements(std::uint64_t window,
        std::uint32_t max_depth, std::uint32_t max_elements);
}
