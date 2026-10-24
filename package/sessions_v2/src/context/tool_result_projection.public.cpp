#include "tool_result_projection.h"
#include "project_tool_result_for_model.h"
#include <context/extension_result_text.h>

#include <error/error.shared_leaf.h>
#include <model_protocol>

#include <utility>
#include <string>
#include <unordered_map>

namespace sessions_v2::detail
{
    void project_tool_messages_for_model(
        nlohmann::json& messages, const nlohmann::json& rules)
    {
        auto checked = model_protocol::tool_results::validate(rules);
        if (!checked)
            throw ErrorException(convert_error<Error>(std::move(*checked.error)));
        if (!messages.is_array())
            return;
        // DB history keeps raw tool_result JSON. Pair its real call ID with
        // the preceding assistant function name so restoring a conversation
        // produces the same text as the original Session tool loop.
        std::unordered_map<std::string, std::string> extension_calls;
        for (auto& message : messages) {
            if (!message.is_object()) continue;
            if (message.value("role", std::string{}) == "assistant"
                && message.contains("tool_calls") && message.at("tool_calls").is_array()) {
                for (const auto& call : message.at("tool_calls")) {
                    if (!call.is_object() || !call.contains("id") || !call.at("id").is_string()
                        || !call.contains("function") || !call.at("function").is_object()) continue;
                    const auto& function = call.at("function");
                    if (!function.contains("name") || !function.at("name").is_string()) continue;
                    extension_calls[call.at("id").get<std::string>()] = function.at("name").get<std::string>();
                }
            }
            if (message.value("role", std::string{}) == "tool"
                && message.contains("tool_call_id") && message.at("tool_call_id").is_string()) {
                const auto found = extension_calls.find(message.at("tool_call_id").get<std::string>());
                if (found != extension_calls.end())
                    project_extension_result_for_model(found->second, message);
            }
            project_tool_result_for_model(message, rules);
        }
    }
}
