#include "matches.h"

#include <algorithm>

namespace event_port::detail
{
    bool matches(
        const std::string& registration_package,
        const std::deque<std::pair<std::string, std::string>>& filters,
        const std::string& event_package,
        std::span<const std::pair<std::string_view, std::string_view>> references) noexcept
    {
        if (!registration_package.empty() && registration_package != event_package)
            return false;
        return std::all_of(filters.begin(), filters.end(), [&](const auto& filter)
        {
            return std::any_of(references.begin(), references.end(), [&](const auto& reference)
            {
                return reference.first == filter.first && reference.second == filter.second;
            });
        });
    }
}
