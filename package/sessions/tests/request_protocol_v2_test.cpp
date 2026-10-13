#include "../excutable/runtime/config_parser.h"
#include <request/compaction.h>
#include <nlohmann/json.hpp>
#include <session_contract.h>

#include <iostream>
#include <stdexcept>
#include <string>
#include <variant>

namespace
{
    using Json = nlohmann::json;

    void expect(bool condition, const char* message)
    {
        if (!condition) throw std::runtime_error(message);
    }

    sessions::SessionConfig configuration(const char* url, const char* effort)
    {
        return sessions_runtime::parse_session_config({
            {"model", {
                {"id", "mock-model"}, {"url", url},
                {"credential_signature", "test"}, {"reasoning_effort", effort}
            }},
            {"protocol", {{"registry_path", HH_PROTOCOL_REGISTRY}}},
            {"conversation", {
                {"history", Json::array()},
                {"current", {{"messages", Json::array()}}},
                {"context_prompt", ""}, {"compaction_prompt", "compact_now_marker"}
            }},
            {"tools", {{"definitions", Json::array()}, {"result_timeout_ms", -1}}},
            {"context", {{"limit_tokens", 1000}, {"compact_threshold_tokens", 800}}},
            {"runtime", {
                {"workspace_path", "."}, {"settings_path", "runtime.toml"},
                {"filesystem_access", "read_only"}, {"network_access", "none"},
                {"apply", false}, {"workspace_registry_mode", "reconcile"},
                {"session_timeout_ms", -1}
            }}
        });
    }

    void check(const std::string& base, bool responses)
    {
        const auto configured = responses
            ? configuration("https://api.openai.com/v1/responses", "high")
            : configuration("https://api.openai.com/v1/chat/completions", "medium");
        const std::string endpoint = base +
            (responses ? "/v1/responses" : "/v1/chat/completions");
        const Json history = Json::array({
            {{"role", "user"}, {"content", "history message"}}
        });
        const Json current = {{"messages", Json::array({
            {{"role", "user"}, {"content", "current message"}}
        })}};
        const Json tools = Json::array({
            {{"type", "function"}, {"function", {
                {"name", "read_file"}, {"description", "Read a file"},
                {"parameters", {{"type", "object"}, {"properties", Json::object()}}}
            }}}
        });

        for (const bool compact : {false, true})
        {
            sessions::CompactionResponse compact_usage;
            Json recorded;
            auto result = sessions::detail::request_with_key(
                configured.provider, endpoint, configured.model_id, "fixture-token",
                "compact_now_marker", current, tools, history, {}, compact, {},
                &compact_usage, [&](const Json& messages) { recorded = messages; },
                "PERSISTENT_CONTEXT_MARKER",
                configured.request_options, configured.request_protocol);
            if (!result && result.error)
                throw std::runtime_error(result.error->message + ": " +
                    Json(result.error->data).dump());
            expect(bool(result), "V2 request/compaction failed");
            expect(result.value->messages == recorded, "Session lost canonical request history");
            expect(result.value->messages.size() == 2, "Unexpected model-context history length");
            expect(std::holds_alternative<sessions::OpenAIUsage>(result.value->usage),
                "V2 usage was not converted to Session usage representation");
            const auto& usage = std::get<sessions::OpenAIUsage>(result.value->usage);
            expect(usage.prompt_tokens == 10 && usage.completion_tokens == 2,
                "V2 usage was calculated incorrectly");
            if (compact)
            {
                expect(result.value->messages.front().at("content") == "short summary",
                    "V2 compaction summary was not used");
                expect(std::holds_alternative<sessions::OpenAIUsage>(compact_usage.usage),
                    "Compaction usage was not retained");
            }
        }

        auto failed = sessions::detail::request_with_key(
            configured.provider, endpoint + "?failure=1", configured.model_id,
            "fixture-token", "compact_now_marker", current, tools, history,
            {}, false, {}, nullptr, {}, "PERSISTENT_CONTEXT_MARKER",
            configured.request_options, configured.request_protocol);
        expect(!failed && failed.error && failed.error->type == "dependency_error"
            && !failed.error->causes.empty()
            && failed.error->causes.front().type == "http_error",
            "New transport must preserve original HTTP error as cause");

        auto no_usage = sessions::detail::request_with_key(
            configured.provider, endpoint + "?without_usage=1", configured.model_id,
            "fixture-token", "compact_now_marker", current, tools, history,
            {}, true, {}, nullptr, {}, "PERSISTENT_CONTEXT_MARKER",
            configured.request_options, configured.request_protocol);
        expect(!no_usage && no_usage.error, "Compaction without usage must fail");
    }
}

int main(int argc, char** argv)
{
    if (argc != 2) return 2;
    try
    {
        check(argv[1], false);
        check(argv[1], true);
        std::cout << "PASS: V2 HTTP request, compaction, effort, usage and HTTP failures for both endpoints\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << "FAIL: " << error.what() << '\n';
        return 1;
    }
}
