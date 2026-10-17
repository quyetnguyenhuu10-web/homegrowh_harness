#pragma once

#include "native_error.shared_leaf.h"

#include <cstdint>
#include <string>
#include <utility>
#include <vector>

namespace computer_use_v2::detail::windows
{
    struct ElementTarget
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

    NativeResult<std::pair<std::int32_t, std::int32_t>> resolve_element_point(
        std::uint64_t window, const ElementTarget& target);
}
