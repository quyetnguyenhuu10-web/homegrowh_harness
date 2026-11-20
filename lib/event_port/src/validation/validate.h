#pragma once

#include "../error/error.shared_leaf.h"

#include <span>
#include <string>
#include <string_view>
#include <utility>

namespace event_port::detail
{
Result<void> validate_event(const std::string& package, const std::string& type,
                            std::span<const std::pair<std::string_view, std::string_view>> references);

Result<void> validate_registration(std::span<const std::pair<std::string_view, std::string_view>> references);
} // namespace event_port::detail
