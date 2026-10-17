#include "exact_context_usage.h"

#include <stdexcept>

namespace sessions_v2::detail
{
    std::uint64_t exact_context_usage(const sessions_v2::RequestUsage& usage)
    {
        if (!usage.is_object() || !usage.contains("context"))
            throw std::runtime_error(
                "sessions_v2 loop requires provider usage after each request");
        const auto& context = usage.at("context");
        if (!context.is_number_unsigned()
            && !(context.is_number_integer() && context.get<std::int64_t>() >= 0))
            throw std::runtime_error("provider usage context must be a nonnegative integer");
        return context.get<std::uint64_t>();
    }
}
