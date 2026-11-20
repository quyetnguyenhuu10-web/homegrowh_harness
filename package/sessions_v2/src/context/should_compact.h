#pragma once

#include <cstdint>

namespace sessions_v2::detail
{
// Pure threshold check on an already validated total. The Session Public
// caller composes the independent overflow-checked sum beforehand.
bool should_compact(std::uint64_t total_usage, std::uint64_t compact_threshold);
} // namespace sessions_v2::detail
