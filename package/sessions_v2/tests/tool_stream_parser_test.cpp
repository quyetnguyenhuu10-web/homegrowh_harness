#include <request/turn.h>
#include <session_v2>

#include <nlohmann/json.hpp>

#include <chrono>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <stdexcept>

namespace
{
    void require(bool value, const char* message)
    {
        if (!value)
            throw std::runtime_error(message);
    }
}

int main()
{
    sessions_v2::detail::ToolStreamParser parser("https://api.openai.com/v1/chat/completions");

    for (int pass = 0; pass < 3; ++pass)
    {
        sessions_v2::detail::ToolStreamParser streaming("https://api.deepseek.com/chat/completions");
        streaming.append(R"({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"first","type":"function","function":{"name":"read","arguments":"{\"path\":"}},{"index":1,"id":"second","type":"function","function":{"name":"read","arguments":"{}"}}]}}]})");
        auto pending = streaming.snapshot();
        require(pending.size() == 2 && !pending[0]["ready"].get<bool>() && pending[1]["ready"].get<bool>(), "Per-call readiness must preserve the incomplete queue head for every provider");
        streaming.append(R"({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"a\"}"}}]}}]})");
        require(streaming.snapshot()[0]["ready"].get<bool>(), "Complete arguments must become ready before stream EOF");
        streaming.append(R"({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":" "}}]}}]})");
        require(streaming.snapshot()[0]["ready"].get<bool>(), "Trailing whitespace must not revoke readiness");
        bool rejected = false;
        try { streaming.append(R"({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{}"}}]}}]})"); }
        catch (const sessions_v2::ErrorException& error)
        {
            rejected = error.error().source == "sessions_v2" && error.error().operation == "parse_tool_stream"
                && error.error().type == "protocol_error" && error.error().data[0]["tool_index"] == 0;
        }
        require(rejected, "Changing a finalized tool must fail instead of executing it twice");
    }

    parser.append(R"({"choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"ignored","content":"ignored","tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read","arguments":"{\"filePath\":\""}}]}}]})");
    parser.append(R"({"choices":[{"index":0,"delta":{"reasoning_content":"still ignored","content":"still ignored","tool_calls":[{"index":0,"function":{"arguments":"a.cpp\"}"}}]}}]})");
    parser.append(R"({"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12},"choices":[]})");
    parser.append("[DONE]");

    const nlohmann::json calls = parser.finish();
    require(calls.size() == 1, "tool call count mismatch");
    require(calls.at(0).at("id") == "call_1", "tool call id mismatch");
    require(
        calls.at(0).at("function").at("name") == "read",
        "tool call name mismatch");
    require(
        calls.at(0).at("function").at("arguments") ==
            R"({"filePath":"a.cpp"})",
        "tool call argument accumulation mismatch");

    sessions_v2::detail::ToolStreamParser malformed("https://nano-gpt.com/api/v1/chat/completions");
    malformed.append(R"({"choices":[{"delta":{"tool_calls":{"function":"bad"}}}]})");
    malformed.append(R"({"choices":[{"delta":{"tool_calls":[{"id":"call_missing_index","function":{"name":7}}]}}]})");

    const nlohmann::json malformed_calls = malformed.finish();
    require(
        malformed_calls.size() == 2,
        "malformed tool calls must be forwarded instead of rejected");

    // Vendor selection comes from URL, while stream locations are loaded
    // from the JSON files. Provider enum is not passed to this parser.
    for (const auto* url : {
        "https://api.openai.com/v1/chat/completions",
        "https://api.deepseek.com/chat/completions",
        "https://nano-gpt.com/api/v1/chat/completions",
        "http://127.0.0.1:18080/v1/chat/completions"})
    {
        sessions_v2::detail::ToolStreamParser candidate(url);
        require(candidate.is_tool_event(R"({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c","function":{"name":"read","arguments":"{}"}}]}}]})"),
            "Rule did not recognize tool delta");
        candidate.append(R"({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c","function":{"name":"read","arguments":"{}"}}]}}]})");
        const auto entries = candidate.snapshot();
        require(entries.size() == 1 && entries.at(0).at("ready") == true,
            "Rule must make a completed indexed tool ready");
        require(entries.at(0).at("tool_call").at("function").at("name") == "read",
            "Tool name lost during JSON projection");
    }

    for (const auto* url : {
        "https://api.openai.com/v1/responses",
        "https://api.deepseek.com/responses",
        "https://nano-gpt.com/api/v1/responses"})
    {
        sessions_v2::detail::ToolStreamParser candidate(url);
        const auto response = R"({"type":"response.output_item.done","item":{"type":"function_call","call_id":"resp-0","name":"read","arguments":"{\"path\":\"a.ts\"}"}})";
        require(candidate.is_tool_event(response), "Responses tool event was not recognized");
        candidate.append(R"({"type":"response.output_item.done","item":{"type":"message","id":"m"}})");
        candidate.append(response);
        auto entries = candidate.snapshot();
        require(entries.size() == 1 && entries.at(0).at("ready") == true,
            "Completed-item tool should be immediately ready");
        require(entries.at(0).at("tool_call").at("id") == "resp-0",
            "Responses call_id not mapped using JSON rule");
        bool duplicate = false;
        try { candidate.append(response); }
        catch (const sessions_v2::ErrorException& error)
        {
            duplicate = error.error().type == "protocol_error";
        }
        require(duplicate, "Duplicate completed-item tool call must not execute twice");
    }

    // Antigravity has a dedicated tools_use DSL selected by protocol_id,
    // even though its wire events currently match OpenAI Responses. No extra
    // URL field or localhost-port-specific routing is necessary.
    {
        std::ifstream input(std::filesystem::path(HH_TOOL_RULES_DIR) / "antigravity.json");
        require(input.good(), "Dedicated Antigravity tools_use rule file is missing");
        const auto rules = nlohmann::json::parse(input);
        const auto& stream = rules.at("responses").at("stream");
        sessions_v2::detail::ToolStreamParser selected(stream, std::in_place);
        const auto completed = R"({"type":"response.output_item.done","item":{"type":"function_call","call_id":"ag_call_1","name":"read_file","arguments":"{\"path\":\"a.ts\"}"}})";
        require(selected.is_tool_event(completed), "Dedicated Antigravity rule ignored function call");
        selected.append(completed);
        const auto entries = selected.snapshot();
        require(entries.size() == 1 && entries[0]["ready"] == true &&
                    entries[0]["tool_call"]["id"] == "ag_call_1" &&
                    entries[0]["tool_call"]["function"]["name"] == "read_file" &&
                    entries[0]["tool_call"]["function"]["arguments"] == R"({"path":"a.ts"})",
                "Dedicated Antigravity rule lost the call ID, name or arguments");

        const auto standalone_route = sessions_v2::detail::ToolStreamParser(
            "http://127.0.0.1:20129/v1/responses");
        require(standalone_route.is_tool_event(completed),
                "Existing localhost Responses fallback should remain supported");
    }

    bool unsupported = false;
    try
    {
        sessions_v2::detail::ToolStreamParser unknown("https://unrecognized.example/v1/responses");
    }
    catch (const sessions_v2::ErrorException& error)
    {
        unsupported = error.error().operation == "resolve_tool_rules";
    }
    require(unsupported, "Unknown URL must not silently select a provider");

    // Changing routing and stream selectors on disk is sufficient to handle
    // a previously unknown provider, with the exact same compiled parser.
    const auto directory = std::filesystem::temp_directory_path() /
        ("hh-tool-rule-test-" + std::to_string(
            std::chrono::steady_clock::now().time_since_epoch().count()));
    std::filesystem::create_directories(directory);
    try
    {
        {
            std::ofstream routes(directory / "url_routes.json");
            routes << R"({"vendors":[{"host":"test.vendor","file":"custom.json"}],"endpoints":[{"suffix":"/events","key":"custom"}]})";
        }
        {
            std::ofstream rules(directory / "custom.json");
            rules << R"({"custom":{"stream":{"mode":"completed_item","event":{"path":["event"],"equals":"finished"},"item":["data"],"where":{"path":["kind"],"equals":"tool"},"id":["toolId"],"name":["operation"],"arguments":["payload"]}}})";
        }
        sessions_v2::detail::ToolStreamParser configured("https://test.vendor/v2/events", directory);
        configured.append(R"({"event":"finished","data":{"kind":"tool","toolId":"custom-id","operation":"read","payload":{"path":"README.md"}}})");
        const auto custom = configured.snapshot();
        require(custom.size() == 1 && custom.at(0).at("ready") == true
            && custom.at(0).at("tool_call").at("id") == "custom-id"
            && custom.at(0).at("tool_call").at("function").at("arguments") == R"({"path":"README.md"})",
            "Custom vendor should require only new URL and selector JSON");

    }
    catch (...)
    {
        std::error_code ignored;
        std::filesystem::remove_all(directory, ignored);
        throw;
    }
    std::error_code ignored;
    std::filesystem::remove_all(directory, ignored);

    std::cout << "sessions_v2 tool stream parser tests passed\n";
    return 0;
}
