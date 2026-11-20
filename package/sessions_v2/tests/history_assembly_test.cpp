#include <model_protocol>
#include <util/append_messages.h>
#include <util/reset_current_messages.h>
#include <util/append_tool_call.h>
#include <util/append_tool_result.h>
#include <util/build_protocol_request.h>
#include <util/build_transcript.h>

#include <stdexcept>
#include <iostream>

namespace
{
using Json = nlohmann::json;

void require(bool condition, const char* message)
{
    if (!condition)
        throw std::runtime_error(message);
}
} // namespace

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

        const Json tool_defs = Json::array({{{"type", "function"}, {"function", {{"name", "Shell"}}}}});
        // Minimal declarative Chat Completions V2 schema for this assembly test.
        const Json user_rule = {
            {"emit",
             {{"object",
               {{"role", {{"const", "user"}}}, {"content", {{"path", Json::array({"content"})}}}}}}}};
        const Json protocol = {
            {"request",
             {{"endpoint", "chat_completions"},
              {"input", "messages"},
              {"context", "system_message"},
              {"tools", "chat_completions"},
              {"stream_options", {{"include_usage", true}}}}},
            {"history_rules", {{"chat_completions", {{"rules", {{"user", Json::array({user_rule})}}}}}}}};
        const Json request = sessions_v2::detail::build_protocol_request(
            protocol, &model_protocol::history::convert, "fixture", joined, tool_defs, "CONTEXT_MARKER", Json::object());
        require(request.at("messages").size() == 3 &&
                    request.at("messages").front().at("content") == "CONTEXT_MARKER" &&
                    request.at("tools") == tool_defs &&
                    request.at("stream_options").at("include_usage") == true,
                "Request assembly must include prompt, tools and usage request explicitly");
        require(joined.front().at("role") == "user" && request.at("messages") != joined,
                "Fixed context must not leak into persisted history");

        const Json summary = sessions_v2::detail::build_protocol_request(
            protocol, &model_protocol::history::convert, "fixture", Json::array({{{"role", "user"}, {"content", "summary"}}}), Json::array(), "",
            Json::object());
        require(summary.at("messages").size() == 1 && !summary.contains("tools") &&
                    summary.at("stream_options").at("include_usage") == true,
                "Summary request must use an isolated single message");
        Json context = {{"messages", Json::array()}};
        sessions_v2::detail::append_tool_call(context, {{"id", "call-a"}, {"function", {{"name", "Shell"}}}});
        sessions_v2::detail::append_tool_call(context, {{"id", "call-b"}, {"function", {{"name", "Shell"}}}});
        require(context.at("messages").size() == 1 && context.at("messages")[0].at("tool_calls").size() == 2,
                "Multiple tool calls must share the assistant message");
        sessions_v2::detail::append_tool_result(context, Json{{"role", "tool"}, {"content", "ok"}});
        require(context.at("messages").size() == 2, "Tool results must be appended separately");
        sessions_v2::detail::reset_current_messages(context);
        require(context.at("messages").empty(), "Reset must clear current messages");

        const auto transcript = sessions_v2::detail::build_transcript(joined);
        require(transcript &&
                    transcript.value->at("content").get<std::string>().find("first") != std::string::npos,
                "Summary transcript must be rendered");

        const std::string png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
        const Json image_parts =
            Json::array({{{"type", "input_text"}, {"text", R"({"kind":"image_asset","sha256":"abc"})"}},
                         {{"type", "input_image"}, {"image_url", "data:image/png;base64," + png}},
                         {{"type", "input_text"}, {"text", "Window inspection details"}}});
        const Json image_history =
            Json::array({{{"role", "user"}, {"content", "Inspect screenshot"}},
                         {{"role", "tool"}, {"tool_call_id", "shot"}, {"content", image_parts}},
                         {{"role", "tool"},
                          {"tool_call_id", "legacy"},
                          {"content", " \n" + Json({{"content_parts", image_parts}}).dump()}}});
        const Json snapshot = image_history;
        const auto with_images = sessions_v2::detail::build_transcript(image_history);
        require(with_images && with_images.value->at("content").is_array(),
                "Multimodal compaction should build a user content-parts array");
        const auto& parts = with_images.value->at("content");
        require(parts.size() == 3 && parts[1].at("image_url") == "data:image/png;base64," + png &&
                    parts[2].at("image_url") == "data:image/png;base64," + png,
                "Native and legacy JSON-wrapped images must be materialized in order");
        const std::string& text = parts[0].at("text").get_ref<const std::string&>();
        require(text.find("Inspect screenshot") != std::string::npos &&
                    text.find("Window inspection details") != std::string::npos &&
                    text.find(png) == std::string::npos && text.find("image_url") == std::string::npos,
                "Text transcript must retain ordinary text but never inline image payloads");
        require(image_history == snapshot, "Image compaction must not mutate canonical history");
        const auto no_bytes = sessions_v2::detail::build_transcript(
            Json::array({{{"role", "tool"},
                          {"tool_call_id", "missing"},
                          {"content", Json{{"kind", "image_asset"}, {"sha256", "abc"}}}}}));
        require(!no_bytes && no_bytes.error,
                "Compaction must not silently claim to inspect unmaterialized assets");
        const auto embedded = sessions_v2::detail::build_transcript(Json::array(
            {{{"role", "user"},
              {"content",
               Json::array(
                   {{{"type", "text"}, {"text", "Please inspect this image"}},
                    {{"kind", "image_asset"}, {"mime_type", "image/png"}, {"data_base64", png}}})}}}));
        require(embedded && embedded.value->at("content").is_array() &&
                    embedded.value->at("content")[1].at("image_url") == "data:image/png;base64," + png &&
                    embedded.value->at("content")[0].at("text").get<std::string>().find(
                        "Please inspect this image") != std::string::npos,
                "Legacy image_asset with embedded bytes must become an image part");
        std::cout << "Session history assembly tests passed\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
