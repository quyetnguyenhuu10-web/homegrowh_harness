#include "context.h"

#include <context_usage>

#include <limits>
#include <stdexcept>
#include <string>
#include <type_traits>
#include <variant>

#include <nlohmann/json.hpp>

namespace sessions_v2::detail
{
    std::uint64_t checked_add(
        std::uint64_t left,
        std::uint64_t right)
    {
        if (right > (std::numeric_limits<std::uint64_t>::max)() - left)
            throw std::overflow_error("sessions_v2 loop context usage overflow");
        return left + right;
    }

    std::uint64_t fixed_context_estimate(
        const nlohmann::json& tool_definitions,
        std::string_view context_prompt)
    {
        // This is the single budget for data repeated in every model request
        // but absent from DB history and compaction. Future fixed-context
        // fields can be appended here without changing checkpoint arithmetic.
        nlohmann::json fixed_context = nlohmann::json::object();
        if (!tool_definitions.empty())
            fixed_context["tools"] = tool_definitions;
        if (!context_prompt.empty())
            fixed_context["messages"] = nlohmann::json::array({
                {{"role", "system"}, {"content", context_prompt}}
            });
        return fixed_context.empty() ? 0 : context_usage::estimate(fixed_context);
    }

    std::uint64_t exact_context_usage(
        const sessions_v2::RequestUsage& usage)
    {
        if (std::holds_alternative<sessions_v2::UsageState>(usage))
        {
            throw std::runtime_error(
                "sessions_v2 loop requires provider usage after each request");
        }

        return std::visit(
            [](const auto& value) -> std::uint64_t
            {
                using T = std::decay_t<decltype(value)>;
                if constexpr (std::is_same_v<T, sessions_v2::UsageState>)
                {
                    throw std::runtime_error(
                        "sessions_v2 loop requires provider usage after each request");
                }
                else if constexpr (std::is_same_v<T, sessions_v2::OpenAIUsage>)
                {
                    return context_usage::openai(
                        value.prompt_tokens,
                        value.completion_tokens);
                }
                else if constexpr (std::is_same_v<T, sessions_v2::DeepSeekUsage>)
                {
                    return context_usage::deepseek(
                        value.prompt_cache_hit_tokens,
                        value.prompt_cache_miss_tokens,
                        value.completion_tokens);
                }
                else
                {
                    return context_usage::bonsai(
                        value.cache_n,
                        value.prompt_n,
                        value.predicted_n);
                }
            },
            usage);
    }

    bool should_compact(
        std::uint64_t usage_checkpoint,
        std::uint64_t current_estimate,
        std::uint64_t compact_threshold)
    {
        const std::uint64_t total_usage =
            checked_add(usage_checkpoint, current_estimate);
        return total_usage > compact_threshold;
    }
}
