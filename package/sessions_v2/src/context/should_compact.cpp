#include "should_compact.h"

namespace sessions_v2::detail
{
bool should_compact(std::uint64_t total_usage, std::uint64_t compact_threshold)
{
    return total_usage > compact_threshold;
}
} // namespace sessions_v2::detail
