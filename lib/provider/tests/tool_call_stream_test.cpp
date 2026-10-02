#include <provider>
#include <iostream>
#include <stdexcept>
#include <type_traits>

namespace
{
    void require(bool value, const char* message) { if (!value) throw std::runtime_error(message); }
    template<class T> T value(provider::Result<T>&& result)
    {
        if (result.error) throw std::runtime_error(provider::serialize_error(*result.error).value->dump());
        return std::move(*result.value);
    }
    void append(provider::ToolCallStream& stream, const char* raw)
    {
        auto result = stream.append(raw);
        if (result.error) throw std::runtime_error(provider::serialize_error(*result.error).value->dump());
    }
}
int main()
{
    try
    {
        static_assert(!std::is_copy_constructible_v<provider::ToolCallStream>);
        static_assert(std::is_nothrow_move_constructible_v<provider::ToolCallStream>);
        for (const auto selected : {provider::Provider::openai, provider::Provider::deepseek, provider::Provider::bonsai})
        {
            auto stream = value(provider::ToolCallStream::create(selected));
            append(stream, R"({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"a","type":"function","function":{"name":"re","arguments":"{\"path\":"}},{"index":1,"id":"b","type":"function","function":{"name":"read","arguments":"{}"}}]}}]})");
            auto initial = value(stream.snapshot());
            require(initial.size() == 2 && !initial[0]["ready"].get<bool>() && initial[1]["ready"].get<bool>(), "Readiness changed between providers");
            append(stream, R"({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"ad","arguments":"\"a\"}"}}]}}]})");
            append(stream, R"({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":" "}}]}}]})");
            require(value(stream.snapshot())[0]["ready"].get<bool>(), "Whitespace revoked tool readiness");
            auto changed = stream.append(R"({"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{}"}}]}}]})");
            require(changed.error && changed.error->source == "provider" && changed.error->operation == "parse_tool_stream"
                && changed.error->type == "protocol_error" && changed.error->data[0]["tool_index"] == 0, "A ready call was allowed to change");
            auto sticky = stream.snapshot();
            require(sticky.error && value(provider::serialize_error(*sticky.error)) == value(provider::serialize_error(*changed.error)), "Original decoder error was overwritten");
        }
        auto raw = value(provider::ToolCallStream::create(provider::Provider::openai));
        auto malformed_json = raw.append("{invalid");
        require(malformed_json.error && malformed_json.error->data.back()["code"] == 101
            && malformed_json.error->data.front()["event"] == "{invalid", "Native JSON parse details were lost");

        auto invalid = value(provider::ToolCallStream::create(provider::Provider::openai));
        append(invalid, R"({"choices":[{"delta":{"tool_calls":[{"index":0,"id":"bad","type":"function","function":{"name":"read","arguments":"{"}},{"id":"missing-index","function":"bad"}]}}]})");
        require(!value(invalid.snapshot())[0]["ready"].get<bool>(), "Malformed arguments became ready before EOF");
        auto eof = value(invalid.snapshot(true));
        require(eof.size() == 2 && eof[0]["ready"].get<bool>() && eof[1]["ready"].get<bool>(), "EOF dropped malformed calls");
        require(eof[0]["tool_call"]["provider_fragments"][0]["function"]["arguments"] == "{", "Malformed provider input was lost");
        auto calls = value(invalid.finish());
        require(calls.size() == 2 && calls[1]["function"] == "bad", "Malformed call was not preserved for an error result");

        auto source = value(provider::ToolCallStream::create(provider::Provider::openai));
        auto moved = std::move(source);
        require(source.append("{}").error.has_value(), "Moved stream remained writable");
        append(moved, "[DONE]");
        require(value(moved.finish()).empty(), "Empty stream produced a tool");
        require(moved.append("{}").error.has_value(), "Finished stream remained writable");
        auto unsupported = provider::ToolCallStream::create(static_cast<provider::Provider>(999));
        require(unsupported.error && unsupported.error->type == "configuration_error", "Unsupported provider silently selected another profile");
        std::cout << "Provider tool stream tests passed\n";
        return 0;
    }
    catch (const std::exception& error) { std::cerr << error.what() << '\n'; return 1; }
}
