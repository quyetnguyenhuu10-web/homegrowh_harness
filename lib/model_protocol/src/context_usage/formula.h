#pragma once

#include <model_protocol>

#include <cstdint>

namespace model_protocol::context_usage::detail
{
    // A missing metric is distinct from zero tokens. The expression
    // interpreter propagates absence (or handles it with explicit coalesce).
    using MaybeTokens = std::optional<std::uint64_t>;
    using TokensResult = Result<MaybeTokens>;

    TokensResult expression(
        const nlohmann::json& node,
        const nlohmann::json& fields,
        std::size_t depth);
}
