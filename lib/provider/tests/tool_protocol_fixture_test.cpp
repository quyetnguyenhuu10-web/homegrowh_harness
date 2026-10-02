#include <provider>
#include <iostream>
#include <stdexcept>

namespace
{
    void require(bool value, const char* message) { if (!value) throw std::runtime_error(message); }
    template<class T> T value(provider::Result<T>&& result)
    {
        if (result.error) throw std::runtime_error(provider::serialize_error(*result.error).value->dump());
        return std::move(*result.value);
    }
    void append(provider::ToolCallStream& stream, const char* event)
    {
        auto result = stream.append(event);
        if (result.error) throw std::runtime_error(provider::serialize_error(*result.error).value->dump());
    }
}
int main()
{
    try
    {
        auto mapped = value(provider::ToolCallStream::create(provider::Provider::openai));
        append(mapped, R"({"kind":"ignored","envelope":{"chunks":[{"actions":[{"slot":0,"token":"wrong","label":"bad","params":"{}"}]}]}})");
        require(value(mapped.snapshot()).empty(), "Rule predicate was ignored");
        append(mapped, R"({"kind":"delta","envelope":{"chunks":[{"actions":[{"slot":0,"token":"a","label":"re","params":"{\"path\":"},{"slot":1,"token":"b","label":"read","params":"{}"}]}]}})");
        auto waiting = value(mapped.snapshot());
        require(waiting.size() == 2 && !waiting[0]["ready"].get<bool>() && waiting[1]["ready"].get<bool>(), "Mapped selector/identity failed");
        append(mapped, R"({"kind":"delta","envelope":{"chunks":[{"actions":[{"slot":0,"label":"read","params":"\"file\"}"}]}]}})");
        auto ready = value(mapped.snapshot());
        require(ready[0]["ready"].get<bool>() && ready[0]["tool_call"]["function"]["name"] == "read", "Replace/append mappings were not generated");
        require(ready[0]["tool_call"]["type"] == "function", "Constant mapping failed");
        auto calls = value(mapped.finish());
        require(calls[0]["function"]["arguments"] == R"({"path":"file"})", "Arguments lost a fragment");

        auto tagged = value(provider::ToolCallStream::create(provider::Provider::deepseek));
        append(tagged, R"({"kind":"begin","data":{"key":"slot-z","token":"c","label":"read","input":"{}"}})");
        require(!value(tagged.snapshot())[0]["ready"].get<bool>(), "Explicit end allowed early readiness");
        append(tagged, R"({"kind":"end","data":{"key":"slot-z"}})");
        require(value(tagged.snapshot())[0]["ready"].get<bool>(), "Explicit end did not complete the named call");
        append(tagged, R"({"kind":"begin","data":{"key":900,"token":"d","label":"read","input":"{\"path\":"}})");
        append(tagged, R"({"kind":"patch","data":{"key":900,"text":"\"next\"}"}})");
        auto partial = value(tagged.snapshot());
        require(partial[1]["tool_index"] == 1 && !partial[1]["ready"].get<bool>(), "first_seen did not assign a dense tool index");
        append(tagged, R"({"kind":"end","data":{"key":900}})");
        require(value(tagged.snapshot())[1]["ready"].get<bool>(), "Tagged rules did not share identity across events");
        require(value(tagged.finish()).size() == 2, "Tagged call count changed");

        auto unfinished = value(provider::ToolCallStream::create(provider::Provider::deepseek));
        append(unfinished, R"({"kind":"begin","data":{"key":9,"token":"pending","label":"read","input":"{}"}})");
        auto missing_end = unfinished.finish();
        require(missing_end.error && missing_end.error->type == "protocol_error" && missing_end.error->data[0]["tool_index"] == 0,
            "EOF substituted for an explicit tool end");

        auto repeated_failure = unfinished.append("{}");
        require(repeated_failure.error && value(provider::serialize_error(*repeated_failure.error))
            == value(provider::serialize_error(*missing_end.error)), "EOF replaced the original decoder failure");

        auto escaped = value(provider::ToolCallStream::create(provider::Provider::openai));
        require(!escaped.append(std::string_view("SKIP\0TAIL", 9)).error, "Generated ignore string lost embedded NUL");
        append(escaped, R"({"kind":"escaped","groups":[{"actions":[{"slot":0,"t\"oken":"quoted","labels":["ignored","read"],"p\u00e1rams":"{}"}]}]})");
        auto escaped_calls = value(escaped.finish());
        require(escaped_calls[0]["id"] == "quoted" && escaped_calls[0]["function"]["name"] == "read",
            "Quoted/Unicode keys or numeric path steps were not preserved by codegen");

        auto objects = value(provider::ToolCallStream::create(provider::Provider::bonsai));
        append(objects, R"({"items":[{"slot":0,"token":"e","label":"read","input":{"path":"old","remove":1,"absent":null,"nested":{"gone":null,"keep":3}}}]})");
        append(objects, R"({"items":[{"slot":0,"input":{"path":"new","remove":null,"extra":2}}]})");
        require(!value(objects.snapshot())[0]["ready"].get<bool>(), "Object patch bypassed explicit completion");
        append(objects, R"({"finished":[{"slot":0}]})");
        auto object_calls = value(objects.finish());
        require(object_calls[0]["function"]["arguments"] == nlohmann::json{{"path", "new"}, {"extra", 2}, {"nested", {{"keep", 3}}}}, "Initial/subsequent object patches did not preserve declared merge semantics");
        std::cout << "JSON-generated alternate tool profiles passed\n";
        return 0;
    }
    catch (const std::exception& error) { std::cerr << error.what() << '\n'; return 1; }
}
