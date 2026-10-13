#include <util/history.h>
#include <util/build_transcript.h>

#include <stdexcept>
#include <iostream>

namespace
{
    using Json = nlohmann::json;

    void require(bool condition, const char* message)
    {
        if (!condition) throw std::runtime_error(message);
    }
}

int main()
{
    try
    {
        const Json history = Json::array({{{"role", "user"}, {"content", "first"}}});
        const Json current = Json::array({{{"role", "user"}, {"content", "second"}}});
        Json joined = Json::array();
        sessions_v2::detail::append_messages(joined, history);
        sessions_v2::detail::append_messages(joined, current);
        require(joined.size() == 2 && history.size() == 1,
            "History concatenation must not mutate original history");

        const Json tool_defs = Json::array({{
            {"type", "function"}, {"function", {{"name", "Shell"}}}}});
        // Minimal declarative Chat Completions V2 schema for this assembly test.
        const Json user_rule = {{"emit", {{"object", {
            {"role", {{"const", "user"}}},
            {"content", {{"path", Json::array({"content"})}}}
        }}}}};
        const Json protocol = {
            {"request", {
                {"endpoint", "chat_completions"}, {"input", "messages"},
                {"context", "system_message"}, {"tools", "chat_completions"},
                {"stream_options", {{"include_usage", true}}}
            }},
            {"history_rules", {{"chat_completions", {{"rules", {
                {"user", Json::array({user_rule})}
            }}}}}}
        };
        const Json request = sessions_v2::detail::build_protocol_request(
            protocol, "fixture", joined, tool_defs, "CONTEXT_MARKER", Json::object());
        require(request.at("messages").size() == 3
            && request.at("messages").front().at("content") == "CONTEXT_MARKER"
            && request.at("tools") == tool_defs
            && request.at("stream_options").at("include_usage") == true,
            "Request assembly must include prompt, tools and usage request explicitly");
        require(joined.front().at("role") == "user"
            && request.at("messages") != joined,
            "Fixed context must not leak into persisted history");

        const Json summary = sessions_v2::detail::build_protocol_request(
            protocol, "fixture",
            Json::array({{{"role", "user"}, {"content", "summary"}}}),
            Json::array(), "", Json::object());
        require(summary.at("messages").size() == 1
            && !summary.contains("tools")
            && summary.at("stream_options").at("include_usage") == true,
            "Summary request must use an isolated single message");
        Json context = {{"messages", Json::array()}};
        sessions_v2::detail::append_tool_call(context, {
            {"id", "call-a"}, {"function", {{"name", "Shell"}}}});
        sessions_v2::detail::append_tool_call(context, {
            {"id", "call-b"}, {"function", {{"name", "Shell"}}}});
        require(context.at("messages").size() == 1
            && context.at("messages")[0].at("tool_calls").size() == 2,
            "Multiple tool calls must share the assistant message");
        sessions_v2::detail::append_tool_result(
            context, Json{{"role", "tool"}, {"content", "ok"}});
        require(context.at("messages").size() == 2,
            "Tool results must be appended separately");
        sessions_v2::detail::reset_current_messages(context);
        require(context.at("messages").empty(), "Reset must clear current messages");

        const auto transcript = sessions_v2::detail::build_transcript(joined);
        require(transcript && transcript.value->at("content").get<std::string>().find("first")
            != std::string::npos, "Summary transcript must be rendered");
        std::cout << "Session history assembly tests passed\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
