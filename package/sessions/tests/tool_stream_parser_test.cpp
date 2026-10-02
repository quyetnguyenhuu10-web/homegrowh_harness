#include <tool/tool_stream_parser.h>
#include <session>

#include <nlohmann/json.hpp>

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
    sessions::detail::ToolStreamParser parser(provider::Provider::openai);

    for (const auto selected : {provider::Provider::openai, provider::Provider::deepseek, provider::Provider::bonsai})
    {
        sessions::detail::ToolStreamParser streaming(selected);
        streaming.append(R"({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"first","type":"function","function":{"name":"read","arguments":"{\"path\":"}},{"index":1,"id":"second","type":"function","function":{"name":"read","arguments":"{}"}}]}}]})");
        auto pending = streaming.snapshot();
        require(pending.size() == 2 && !pending[0]["ready"].get<bool>() && pending[1]["ready"].get<bool>(), "Per-call readiness must preserve the incomplete queue head for every provider");
        streaming.append(R"({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"a\"}"}}]}}]})");
        require(streaming.snapshot()[0]["ready"].get<bool>(), "Complete arguments must become ready before stream EOF");
        streaming.append(R"({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":" "}}]}}]})");
        require(streaming.snapshot()[0]["ready"].get<bool>(), "Trailing whitespace must not revoke readiness");
        bool rejected = false;
        try { streaming.append(R"({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{}"}}]}}]})"); }
        catch (const sessions::ErrorException& error)
        {
            rejected = error.error().source == "provider" && error.error().operation == "parse_tool_stream"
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

    sessions::detail::ToolStreamParser malformed(provider::Provider::openai);
    malformed.append(R"({"choices":[{"delta":{"tool_calls":{"function":"bad"}}}]})");
    malformed.append(R"({"choices":[{"delta":{"tool_calls":[{"id":"call_missing_index","function":{"name":7}}]}}]})");

    const nlohmann::json malformed_calls = malformed.finish();
    require(
        malformed_calls.size() == 2,
        "malformed tool calls must be forwarded instead of rejected");

    std::cout << "sessions tool stream parser tests passed\n";
    return 0;
}
