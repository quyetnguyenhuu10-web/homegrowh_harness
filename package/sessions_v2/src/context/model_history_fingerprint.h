#pragma once

#include <cstddef>
#include <string>
#include <nlohmann/json.hpp>

namespace sessions_v2::detail
{
// SHA-256 of the exact model-facing JSON array prefix, serialized by the
// same native JSON implementation at close and registration.
std::string model_history_fingerprint(const nlohmann::json& messages, std::size_t count);
} // namespace sessions_v2::detail
