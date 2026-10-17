#include "build_protocol_request.h"

#include <model_protocol>
#include <error/error.shared_leaf.h>

#include <map>
#include <string>

namespace sessions_v2::detail
{
    void require_complete_tool_results(const nlohmann::json& messages)
    {
        if (!messages.is_array()) return;
        std::map<std::string, std::size_t> pending;
        for (const auto& message : messages)
        {
            if (!message.is_object()) continue;
            const auto type = message.value("type", nlohmann::json());
            const auto role = message.value("role", nlohmann::json());
            const auto add = [&pending](const nlohmann::json& id)
            {
                if (id.is_string() && !id.get_ref<const std::string&>().empty())
                    ++pending[id.get<std::string>()];
            };
            const auto complete = [&pending](const nlohmann::json& id)
            {
                if (!id.is_string()) return;
                const auto found = pending.find(id.get<std::string>());
                if (found == pending.end()) return;
                if (--found->second == 0) pending.erase(found);
            };
            // Responses represents each function call/output as its own item.
            if (type == "function_call")
                add(message.value("call_id", nlohmann::json()));
            else if (type == "function_call_output")
                complete(message.value("call_id", nlohmann::json()));
            // Chat Completions may group multiple calls in one assistant item.
            if (role == "assistant" && message.contains("tool_calls")
                && message.at("tool_calls").is_array())
                for (const auto& call : message.at("tool_calls"))
                    if (call.is_object()) add(call.value("id", nlohmann::json()));
            if (role == "tool")
                complete(message.value("tool_call_id", nlohmann::json()));
        }
        if (!pending.empty())
        {
            nlohmann::json ids = nlohmann::json::array();
            for (const auto& [id, count] : pending)
                ids.push_back({{"tool_call_id", id}, {"missing_outputs", count}});
            throw ErrorException(Error{
                "sessions_v2", "validate_tool_history", "validation_error",
                "Model request contains a function call without its tool output",
                {{{"unpaired_tool_calls", std::move(ids)}}}, {}});
        }
    }

    nlohmann::json build_protocol_request(
        const nlohmann::json& protocol,
        const std::string& model_id,
        const nlohmann::json& transcript,
        const nlohmann::json& tools,
        std::string_view context_prompt,
        const nlohmann::json& request_options,
        const std::filesystem::path& workspace_path,
        bool image_enabled)
    {
        using json = nlohmann::json;
        if (!protocol.is_object() || !protocol.contains("request")
            || !protocol.contains("history_rules"))
            throw std::invalid_argument("request protocol has no schema or history rules");
        const auto& schema = protocol.at("request");
        const std::string endpoint = schema.at("endpoint").get<std::string>();
        const std::string input_key = schema.at("input").get<std::string>();
        const std::string context_mode = schema.at("context").get<std::string>();
        const std::string tool_mode = schema.at("tools").get<std::string>();
        if ((input_key != "input" && input_key != "messages")
            || (context_mode != "instructions" && context_mode != "system_message")
            || (tool_mode != "responses" && tool_mode != "chat_completions"))
            throw std::invalid_argument("request schema has an unsupported generic envelope mode");
        if (!tools.is_array() || !request_options.is_object())
            throw std::invalid_argument("tools must be an array and request options an object");

        // The Session does not invent outputs when an earlier Send persisted
        // an incomplete call. Reject locally instead of sending invalid input.
        require_complete_tool_results(transcript);

        auto converted = model_protocol::history::convert(
            protocol.at("history_rules"), endpoint, transcript);
        if (!converted)
            throw ErrorException(convert_error<Error>(std::move(*converted.error)));
        json input = std::move(*converted.value);
        require_complete_tool_results(input);
        (void)workspace_path;
        (void)image_enabled; // Tool content is already fully formed; DSL forwards it unchanged.
        json body = {{"model", model_id}, {"stream", true}};
        if (!context_prompt.empty())
        {
            if (context_mode == "system_message")
                input.insert(input.begin(),
                    json{{"role", "system"}, {"content", std::string(context_prompt)}});
            else
                body["instructions"] = std::string(context_prompt);
        }
        body[input_key] = std::move(input);
        if (!tools.empty())
        {
            if (tool_mode == "chat_completions")
                body["tools"] = tools;
            else
            {
                json output = json::array();
                for (const auto& tool : tools)
                {
                    if (!tool.is_object() || tool.value("type", "") != "function"
                        || !tool.contains("function") || !tool.at("function").is_object())
                        throw std::invalid_argument("Responses tools must have function definitions");
                    json flattened = tool.at("function");
                    flattened["type"] = "function";
                    output.push_back(std::move(flattened));
                }
                body["tools"] = std::move(output);
            }
        }
        if (schema.contains("stream_options"))
            body["stream_options"] = schema.at("stream_options");
        for (auto it = request_options.begin(); it != request_options.end(); ++it)
        {
            if (body.contains(it.key()))
                throw std::invalid_argument("Request option conflicts with generated envelope: " + it.key());
            body[it.key()] = it.value();
        }
        return body;
    }
}
