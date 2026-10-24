#include "native_response_replay.h"
#include <unordered_set>
#include <string>

namespace sessions_v2::detail
{
    nlohmann::json native_response_replay(const nlohmann::json& output,
        const nlohmann::json& approved_messages)
    {
        if (!output.is_array() || output.empty()) return approved_messages;
        using json = nlohmann::json;
        json replay = json::array();
        std::unordered_set<std::string> represented;
        for (const auto& item : output)
        {
            if (!item.is_object()) continue;
            json row{{"role", "assistant"}, {"response_item", item}};
            if (item.value("type", "") == "message" && item.contains("content")
                && item.at("content").is_array())
            {
                std::string content;
                for (const auto& part : item.at("content"))
                    if (part.is_object() && part.value("type", "") == "output_text"
                        && part.contains("text") && part.at("text").is_string())
                        content += part.at("text").get<std::string>();
                row["content"] = std::move(content);
                if (item.contains("phase")) row["phase"] = item.at("phase");
            }
            else if (item.value("type", "") == "function_call"
                && item.contains("call_id") && item.at("call_id").is_string()
                && item.contains("name") && item.contains("arguments"))
            {
                const auto id = item.at("call_id").get<std::string>();
                represented.insert(id);
                row["tool_calls"] = json::array({{
                    {"id", id}, {"type", "function"},
                    {"function", {{"name", item.at("name")}, {"arguments", item.at("arguments")}}}
                }});
            }
            replay.push_back(std::move(row));
        }
        // The SSE stream is allowed to omit response.completed.output or
        // output_item.done. Never delete a tool call that Session already
        // executed: doing so leaves an orphan function_call_output and makes
        // the model reissue the same tool operation.
        json missing = json::array();
        for (const auto& row : approved_messages)
        {
            if (!row.is_object() || row.value("role", "") != "assistant"
                || !row.contains("tool_calls") || !row.at("tool_calls").is_array()) continue;
            for (const auto& call : row.at("tool_calls"))
                if (call.is_object() && call.contains("id") && call.at("id").is_string()
                    && represented.insert(call.at("id").get<std::string>()).second)
                    missing.push_back(call);
        }
        if (!missing.empty())
            replay.push_back({{"role", "assistant"}, {"tool_calls", std::move(missing)}});
        for (const auto& row : approved_messages)
            if (row.is_object() && row.value("role", "") == "tool")
                replay.push_back(row);
        return replay;
    }
}
