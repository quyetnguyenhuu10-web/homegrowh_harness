#pragma once

#include <cstdint>
#include <session_v2>

namespace sessions_v2::detail
{
    std::uint64_t exact_context_usage(const sessions_v2::RequestUsage& usage);
}
