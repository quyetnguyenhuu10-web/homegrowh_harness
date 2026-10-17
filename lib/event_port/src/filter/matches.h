#pragma once

#include <deque>
#include <span>
#include <string>
#include <string_view>
#include <utility>

namespace event_port::detail
{
    bool matches(
        const std::string& registration_package,
        const std::deque<std::pair<std::string, std::string>>& filters,
        const std::string& event_package,
        std::span<const std::pair<std::string_view, std::string_view>> references) noexcept;
}
