#include <request/compaction.h>
#include "../excutable/runtime/config_parser.h"

#include <iostream>
#include <stdexcept>

namespace
{
    using Json = nlohmann::json;
    void require(bool condition, const char* message)
    {
        if (!condition) throw std::runtime_error(message);
    }
    bool has_data(const sessions::Error& error, const char* key, const Json& value)
    {
        for (const auto& item : error.data)
            if (item.is_object() && item.contains(key) && item.at(key) == value)
                return true;
        return false;
    }
    sessions::SessionConfig resolve_fixture(const std::string& url, bool responses)
    {
        Json model = {
            {"id", "fixture-model"}, {"url", url}, {"credential_signature", "fixture"}
        };
        if (responses) model["reasoning_effort"] = "high";
        return sessions_runtime::parse_session_config({
            {"model", std::move(model)},
            {"protocol", {{"registry_path", HH_PROTOCOL_REGISTRY}}},
            {"conversation", {{"history", Json::array()},
                {"current", {{"messages", Json::array()}}},
                {"compaction_prompt", ""}}},
            {"tools", {{"definitions", Json::array()}, {"result_timeout_ms", -1}}},
            {"context", {{"limit_tokens", 1000}, {"compact_threshold_tokens", 800}}},
            {"runtime", {{"workspace_path", "."}, {"settings_path", "runtime.toml"},
                {"filesystem_access", "read_only"}, {"network_access", "none"},
                {"apply", false}, {"workspace_registry_mode", "reconcile"},
                {"session_timeout_ms", -1}}}
        });
    }
}

int main(int argc, char** argv)
{
    if (argc != 2) return 2;
    try
    {
        const std::string base = argv[1];
        const auto chat_protocol = resolve_fixture(base + "/chat/completions", false);
        const Json current = {
            {"messages", Json::array({{{"role", "user"}, {"content", "continue"}}})}};
        const Json history = Json::array({{{"role", "user"}, {"content", "history"}}});
        for (bool compact : {false, true})
        {
            auto failed = sessions::detail::request_with_key(
                sessions::TransportProvider::openai, base + "/http", "fixture-model",
                "", "summarize", current, Json::array(), history, {},
                compact, {}, nullptr, {}, {},
                chat_protocol.request_options, chat_protocol.request_protocol);
            require(!failed && failed.error->type == "dependency_error"
                && failed.error->causes.size() == 1
                && failed.error->causes.front().type == "http_error"
                && has_data(*failed.error, "phase", compact
                    ? Json("summary_request") : Json("response_request")),
                "Session compaction must preserve HTTP causes and execution phase");
        }
        for (const char* path : {"/without_usage", "/empty"})
        {
            auto failed = sessions::detail::request_with_key(
                sessions::TransportProvider::openai, base + path, "fixture-model",
                "", "summarize", current, Json::array(), history, {},
                true, {}, nullptr, {}, {},
                chat_protocol.request_options, chat_protocol.request_protocol);
            require(!failed, "Summary without usage/content must fail");
        }
        auto compacted = sessions::detail::request_with_key(
            sessions::TransportProvider::openai, base + "/ok", "fixture-model",
            "", "summarize", current, Json::array(), history, {},
            true, {}, nullptr, {}, {},
            chat_protocol.request_options, chat_protocol.request_protocol);
        require(compacted && compacted.value->messages.size() == 2,
            "Compacted history must retain summary and current messages");
        for (bool compact : {false, true})
        {
            Json observed = Json::array();
            auto fixed = sessions::detail::request_with_key(
                sessions::TransportProvider::openai, base + "/context_check", "fixture-model",
                "", "summarize", current, Json::array(), history, {},
                compact, {}, nullptr,
                [&](const Json& messages) { observed = messages; },
                "PERSISTENT_CONTEXT_MARKER",
                chat_protocol.request_options, chat_protocol.request_protocol);
            require(fixed && fixed.value->messages == observed
                && observed.size() == 2
                && observed.front().at("role") != "system",
                "Fixed context must only be attached to final outbound request");
        }
        auto bad_transcript = sessions::detail::request_with_key(
            sessions::TransportProvider::openai, base + "/ok", "fixture-model",
            "", "summarize", current, Json::array(),
            Json::array({Json::object()}), {}, true, {}, nullptr, {}, {},
            chat_protocol.request_options, chat_protocol.request_protocol);
        require(!bad_transcript && bad_transcript.error->causes.size() == 1
            && has_data(bad_transcript.error->causes.front(), "id", 403),
            "Transcript JSON exception must remain in nested causes");
        const Json tools = Json::array({{
            {"type", "function"},
            {"function", {{"name", "echo"}, {"description", "Echo"},
                {"parameters", {{"type", "object"}, {"properties", Json::object()}}}}}
        }});
        for (const std::string& endpoint_type :
            {std::string("chat/completions"), std::string("responses"), std::string("bonsai")})
        {
            const bool responses = endpoint_type == "responses";
            const auto url = base + "/" + endpoint_type;
            const auto config = resolve_fixture(url, responses);
            for (bool compact : {false, true})
            {
                Json forwarded = Json::array();
                sessions::CompactionResponse intermediate;
                const auto result = sessions::detail::request_with_key(
                    config.provider, url, config.model_id, "",
                    "condense-fixture", current, tools, history, {},
                    compact, {}, &intermediate,
                    [&](const Json& messages) { forwarded = messages; },
                    "PERSISTENT_CONTEXT_MARKER",
                    config.request_options, config.request_protocol);
                if (!result)
                {
                    std::cerr << "new wire request failed ("
                              << endpoint_type
                              << ", compact=" << compact << "): "
                              << result.error->message << '\n';
                    for (const auto& cause : result.error->causes)
                        std::cerr << "cause: " << cause.type << ": "
                                  << cause.message << '\n';
                }
                require(static_cast<bool>(result),
                    "New model_protocol transport/compaction must complete");
                require(result.value->messages == forwarded
                    && result.value->messages.size() == 2
                    && result.value->messages[0].at("role") == "user"
                    && (!compact || result.value->messages[0].at("content")
                        == "condensed-summary"),
                    "New request must keep canonical history and summary before the current turn");
                if (std::holds_alternative<sessions::UsageState>(result.value->usage))
                    std::cerr << "SSE usage unavailable: " << endpoint_type
                              << ", compact=" << compact << '\n';
                require(!std::holds_alternative<sessions::UsageState>(result.value->usage),
                    "New request must retain exact SSE usage");
                require(std::holds_alternative<sessions::UsageState>(intermediate.usage) != compact,
                    "Compaction must retain exact summary-request usage separately");
            }
        }
        std::cout << "Session compaction HTTP regression tests passed\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
