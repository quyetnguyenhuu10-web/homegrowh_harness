#include "../excutable/runtime/config_parser.h"
#include "../src/util/history.h"
#include "../src/context/tool_result_projection.h"

#include <nlohmann/json.hpp>
#include <session_contract.h>

#include <iostream>
#include <filesystem>
#include <fstream>
#include <chrono>
#include <stdexcept>
#include <string>

using json = nlohmann::json;

namespace
{
    void require(bool ok, const std::string& message)
    {
        if (!ok) throw std::runtime_error(message);
    }

    json config(std::string url, json effort = nullptr)
    {
        json model = {
            {"id", "example"}, {"url", std::move(url)},
            {"credential_signature", "test/default"}
        };
        if (!effort.is_null()) model["reasoning_effort"] = std::move(effort);
        return {
            {"model", std::move(model)},
            {"protocol", {{"registry_path", HH_PROTOCOL_REGISTRY}}},
            {"conversation", {
                {"history", json::array()}, {"current", {{"messages", json::array()}}},
                {"context_prompt", ""}, {"compaction_prompt", ""}
            }},
            {"tools", {{"definitions", json::array()}, {"result_timeout_ms", -1}}},
            {"context", {{"limit_tokens", 100}, {"compact_threshold_tokens", 80}}},
            {"runtime", {
                {"workspace_path", "."}, {"settings_path", "test.toml"},
                {"filesystem_access", "read_only"}, {"network_access", "none"},
                {"apply", false}, {"workspace_registry_mode", "reconcile"},
                {"session_timeout_ms", -1}
            }}
        };
    }

    void reject(json input)
    {
        try
        {
            (void)sessions_runtime::parse_session_config(std::move(input));
        }
        catch (const std::exception&)
        {
            return;
        }
        throw std::runtime_error("Invalid V2 config was accepted");
    }
}

int main()
{
    try
    {
        const auto openai = sessions_runtime::parse_session_config(config(
            "https://api.openai.com/v1/responses", "high"));
        require(openai.provider == sessions::TransportProvider::openai,
            "OpenAI transport must resolve from URL");
        require(openai.request_options == json({{"reasoning", {{"effort", "high"}}}}),
            "Responses effort mapping incorrect");
        require(openai.request_protocol.at("tool_result_rules").at("rules").size() == 2,
            "Tool-result rules must load through the protocol registry");
        auto tool_message = json{{"role", "tool"}, {"tool_call_id", "read-1"}, {"content", json({
            {"results", json::array({{{"ok", true}, {"error", nullptr}, {"value", {
                {"title", "file"}, {"metadata", json::object()}, {"output", "line 1\n\nline 3"}
            }}}})}
        }).dump()}};
        sessions::detail::project_tool_result_for_model(
            tool_message, openai.request_protocol.at("tool_result_rules"));
        require(tool_message.at("content") == "line 1\n\nline 3",
            "Registry-selected tool-result rules must reach model context");
        const auto projected_response = sessions::detail::build_protocol_request(
            openai.request_protocol, openai.model_id, json::array({tool_message}),
            json::array(), "", openai.request_options);
        require(projected_response.at("input")[0].at("output") == "line 1\n\nline 3"
            && projected_response.at("input")[0].at("call_id") == "read-1",
            "Responses history must carry decoded text and preserve tool correlation");
        const auto response = sessions::detail::build_protocol_request(
            openai.request_protocol, openai.model_id, json::array(),
            json::array(), "", openai.request_options);
        require(response.at("reasoning").at("effort") == "high",
            "Resolved effort did not reach request body");
        const json tools = json::array({
            {{"type", "function"}, {"function", {
                {"name", "read_file"}, {"description", "Read file"},
                {"parameters", {{"type", "object"}, {"properties", json::object()}}}
            }}}
        });
        const auto responses_body = sessions::detail::build_protocol_request(
            openai.request_protocol, openai.model_id,
            json::array({{{"role", "user"}, {"content", "question"}},
                         {{"role", "assistant"}, {"tool_calls", json::array({
                            {{"id", "call-1"}, {"function", {
                                {"name", "read_file"}, {"arguments", "{}"}
                            }}}
                         })}},
                         {{"role", "tool"}, {"tool_call_id", "call-1"}, {"content", "done"}}}),
            tools, "fixed context", openai.request_options);
        require(responses_body.contains("input") && !responses_body.contains("messages")
            && !responses_body.contains("stream_options")
            && responses_body.at("instructions") == "fixed context"
            && responses_body.at("input").size() == 3
            && responses_body.at("input")[1].at("type") == "function_call"
            && responses_body.at("input")[2].at("type") == "function_call_output"
            && responses_body.at("tools")[0].at("name") == "read_file"
            && !responses_body.at("tools")[0].contains("function")
            && responses_body.at("reasoning").at("effort") == "high",
            "Responses request envelope or canonical tools are invalid");
        const auto summary_responses_body = sessions::detail::build_protocol_request(
            openai.request_protocol, openai.model_id,
            json::array({{{"role", "user"}, {"content", "summarize"}}}),
            json::array(), "", openai.request_options);
        require(summary_responses_body.contains("input")
            && !summary_responses_body.contains("messages")
            && summary_responses_body.at("reasoning").at("effort") == "high",
            "Compaction must use the same Responses protocol");

        const auto chat = sessions_runtime::parse_session_config(config(
            "https://api.openai.com/v1/chat/completions", "medium"));
        require(chat.request_options == json({{"reasoning_effort", "medium"}}),
            "Chat Completions effort should be top-level");
        const auto chat_body = sessions::detail::build_protocol_request(
            chat.request_protocol, chat.model_id, json::array(),
            json::array(), "", chat.request_options);
        require(chat_body.at("reasoning_effort") == "medium",
            "Chat effort not forwarded into request body");
        const auto chat_protocol_body = sessions::detail::build_protocol_request(
            chat.request_protocol, chat.model_id,
            json::array({{{"role", "user"}, {"content", "question"}}}),
            tools, "fixed context", chat.request_options);
        require(chat_protocol_body.contains("messages")
            && chat_protocol_body.at("messages").size() == 2
            && chat_protocol_body.at("messages")[0].at("role") == "system"
            && chat_protocol_body.at("tools")[0].contains("function")
            && chat_protocol_body.at("stream_options").at("include_usage") == true,
            "Chat Completions request envelope is invalid");
        const auto summary_body = sessions::detail::build_protocol_request(
            chat.request_protocol, chat.model_id,
            json::array({{{"role", "user"}, {"content", "summarize"}}}),
            json::array(), "", chat.request_options);
        require(summary_body.at("reasoning_effort") == "medium",
            "Compaction must retain reasoning option");

        const auto deepseek = sessions_runtime::parse_session_config(config(
            "https://api.deepseek.com/responses", "high"));
        require(deepseek.provider == sessions::TransportProvider::deepseek
            && deepseek.request_options.at("reasoning").at("effort") == "high",
            "DeepSeek Responses effort must be data-driven");
        const auto nano = sessions_runtime::parse_session_config(config(
            "https://nano-gpt.com/api/v1/responses", "medium"));
        require(nano.request_options.at("reasoning").at("effort") == "medium",
            "NanoGPT Responses effort must be data-driven");

        const auto absent = sessions_runtime::parse_session_config(config(
            "https://api.openai.com/v1/responses"));
        require(absent.request_options.empty(),
            "Missing effort must omit request option");
        require(!absent.traverse_ancestors,
            "Direct Session callers must opt into ancestor traversal");
        auto scoped = config("https://api.openai.com/v1/responses");
        scoped["runtime"]["traverse_ancestors"] = true;
        const auto scoped_session = sessions_runtime::parse_session_config(std::move(scoped));
        require(scoped_session.traverse_ancestors,
            "Session V2 must preserve explicit ancestor-only traversal policy");
        auto malformed_traverse = config("https://api.openai.com/v1/responses");
        malformed_traverse["runtime"]["traverse_ancestors"] = "true";
        reject(std::move(malformed_traverse));
        reject(config("https://api.deepseek.com/responses", "medium"));
        reject(config("https://unsupported.example/v1/responses", "high"));
        reject(config("https://api.openai.com/v1/responses", 42));
        reject(config("https://flanking-strategic-murkiness.ngrok-free.dev/v1/chat/completions", "high"));
        auto missing_registry = config("https://api.openai.com/v1/responses", "medium");
        missing_registry.at("protocol")["registry_path"] = "missing-protocol-rule.json";
        reject(std::move(missing_registry));

        // A previously unknown provider sharing an existing transport is
        // supported by changing registry data only, not by rebuilding C++.
        const auto temp = std::filesystem::temp_directory_path()
            / ("hh-session-config-v2-" + std::to_string(
                std::chrono::steady_clock::now().time_since_epoch().count()) + ".json");
        try
        {
            std::ifstream source(HH_PROTOCOL_REGISTRY);
            json registry = json::parse(source);
            registry["tool_results"] = (std::filesystem::path(HH_PROTOCOL_REGISTRY).parent_path()
                / "tool_results.json").string();
            registry["routes"].push_back({
                {"host", "custom.example"}, {"suffix", "/messages"}, {"protocol", "custom"}
            });
            registry["protocols"]["custom"] = {
                {"transport_provider", "openai"},
                {"request", {
                    {"endpoint", "chat_completions"}, {"input", "messages"},
                    {"context", "system_message"}, {"tools", "chat_completions"},
                    {"summary_delta", {"choices", 0, "delta", "content"}},
                    {"usage_parent", json::array()}
                }},
                {"history", (std::filesystem::path(HH_PROTOCOL_REGISTRY).parent_path().parent_path()
                    / "lib/model_protocol/src/history/openai.json").string()},
                {"usage", (std::filesystem::path(HH_PROTOCOL_REGISTRY).parent_path().parent_path()
                    / "lib/model_protocol/src/context_usage/openai.json").string()},
                {"reasoning_effort", {
                    {"path", {"custom", "effort"}}, {"allowed", {"medium"}}
                }}
            };
            {
                std::ofstream output(temp);
                output << registry.dump(2);
                require(output.good(), "Could not write temporary protocol JSON");
            }
            auto custom = config("https://custom.example/v1/messages", "medium");
            custom["protocol"]["registry_path"] = temp.string();
            const auto resolved = sessions_runtime::parse_session_config(std::move(custom));
            require(resolved.request_options.at("custom").at("effort") == "medium",
                "A new compatible vendor must require only JSON changes");
        }
        catch (...)
        {
            std::error_code ignored;
            std::filesystem::remove(temp, ignored);
            throw;
        }
        std::error_code ignored;
        std::filesystem::remove(temp, ignored);
        std::cout << "PASS: URL route, V2 contract, effort mapping, omitted/invalid values and body forwarding\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << "FAIL: " << error.what() << '\n';
        return 1;
    }
}
