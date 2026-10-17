#include "context.h"
#include "checked_add.h"

namespace sessions_v2::detail
{
    bool should_compact(std::uint64_t usage_checkpoint,
        std::uint64_t current_estimate, std::uint64_t compact_threshold)
    {
        const std::uint64_t total_usage = checked_add(usage_checkpoint, current_estimate);
        return total_usage > compact_threshold;
    }
}
