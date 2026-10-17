#pragma once
#include <cstdint>
#include <nlohmann/json_fwd.hpp>

namespace model_protocol::context_usage::detail
{
    std::uint64_t serialized_estimate(const nlohmann::json& value);
}
