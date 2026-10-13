#include "history.h"
#include <model_protocol>
#include <error/error.h>
#include <session_v2>
#include <stdexcept>

namespace sessions_v2::detail
{
    void append_messages(nlohmann::json& destination, const nlohmann::json& source)
    {
        if (source.empty()) return;
        if (source.is_array())
        {
            for (const auto& message : source) destination.push_back(message);
            return;
        }
        destination.push_back(source);
    }

    nlohmann::json build_protocol_request(
        const nlohmann::json& protocol,
        const std::string& model_id,
        const nlohmann::json& transcript,
        const nlohmann::json& tools,
        std::string_view context_prompt,
        const nlohmann::json& request_options)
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

        auto converted = model_protocol::history::convert(
            protocol.at("history_rules"), endpoint, transcript);
        if (!converted)
            throw ErrorException(convert_error<Error>(std::move(*converted.error)));
        json input = std::move(*converted.value);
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

    void reset_current_messages(nlohmann::json& current)
    {
        current = {{"messages", nlohmann::json::array()}};
    }

    void append_tool_call(nlohmann::json& current, nlohmann::json&& tool_call)
    {
        auto& messages = current.at("messages");
        if (!messages.empty() && messages.back().is_object()
            && messages.back().value("role", "") == "assistant"
            && messages.back().contains("tool_calls")
            && messages.back().at("tool_calls").is_array())
        {
            messages.back().at("tool_calls").push_back(std::move(tool_call));
            return;
        }
        messages.push_back({
            {"role", "assistant"},
            {"tool_calls", nlohmann::json::array({std::move(tool_call)})}
        });
    }

    void append_tool_result(nlohmann::json& current, nlohmann::json&& tool_result)
    {
        current.at("messages").push_back(std::move(tool_result));
    }
}
