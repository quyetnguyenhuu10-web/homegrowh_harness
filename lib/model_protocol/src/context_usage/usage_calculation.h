#pragma once

#include <model_protocol>

#include <cstdint>

namespace model_protocol::context_usage::detail
{
    using MaybeTokens = std::optional<std::uint64_t>;
    using TokensResult = Result<MaybeTokens>;

    Result<nlohmann::json> select_usage_path(
        const nlohmann::json& value, const nlohmann::json& path);
    TokensResult resolve_usage_field(
        const nlohmann::json& usage, const nlohmann::json& paths, std::string_view name);
    TokensResult expression(
        const nlohmann::json& node, const nlohmann::json& fields, std::size_t depth);
}
