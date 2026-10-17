#include "fixed_context_estimate.h"

#include <model_protocol>
#include <nlohmann/json.hpp>

namespace sessions_v2::detail
{
    std::uint64_t fixed_context_estimate(const nlohmann::json& tool_definitions,
        std::string_view context_prompt)
    {
        // Fixed request context is not persisted in history or compaction.
        nlohmann::json fixed_context = nlohmann::json::object();
        if (!tool_definitions.empty())
            fixed_context["tools"] = tool_definitions;
        if (!context_prompt.empty())
            fixed_context["messages"] = nlohmann::json::array({
                {{"role", "system"}, {"content", context_prompt}}
            });
        return fixed_context.empty() ? 0 : model_protocol::context_usage::estimate(fixed_context);
    }
}
