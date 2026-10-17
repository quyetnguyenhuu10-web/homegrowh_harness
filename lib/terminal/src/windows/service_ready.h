#pragma once

#include <cstdint>

namespace terminal::detail
{
    std::uint32_t mark_service_ready(std::uint64_t inherited_event);
}
