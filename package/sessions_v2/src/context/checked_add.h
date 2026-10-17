#pragma once

#include <cstdint>

namespace sessions_v2::detail
{
    std::uint64_t checked_add(std::uint64_t left, std::uint64_t right);
}
