#include <event_port>
#include <error/event_port.h>
#include <request/turn.h>

#include <iostream>
#include <stdexcept>
#include <thread>
#include <vector>

namespace
{
    using nlohmann::json;

    void require(bool condition, const char* message)
    {
        if (!condition) throw std::runtime_error(message);
    }

    void send(sessions_v2::EventSink sink, std::string raw)
    {
        require(sink.on_event != nullptr, "Missing provider event callback");
        auto result = sink.on_event(sink.context, std::move(raw));
        require(!result.error, "Provider event callback failed");
    }

    void finish(sessions_v2::EventSink sink)
    {
        require(sink.on_finished != nullptr, "Missing provider finished callback");
        auto result = sink.on_finished(sink.context);
        require(!result.error, "Provider finished callback failed");
    }

    const event_port::Event& event_at(
        const std::vector<event_port::EventPtr>& events,
        std::size_t index,
        const char* type)
    {
        require(index < events.size(), "Missing provider event");
        require(events[index] != nullptr, "Provider event is null");
        require(events[index]->type == type, "Unexpected provider event type");
        return *events[index];
    }
}

namespace sessions_v2
{
    CompactionResult compact_history(
        const std::string&, sessions_v2::TransportProvider, const std::string&, const std::string&,
        std::string_view, const nlohmann::json&, sessions_v2::EventSink,
        const nlohmann::json&, const nlohmann::json&)
    {
        throw std::runtime_error("compact_history is not used by the turn snapshot fixture");
    }

    CompactionResult request(
        const std::string&, sessions_v2::TransportProvider, const std::string& endpoint, const std::string&,
        std::string_view, std::string_view, const nlohmann::json&, const nlohmann::json&, bool compact,
        const nlohmann::json&, sessions_v2::EventSink response_sink,
        sessions_v2::EventSink summary_sink, CompactionResponse*,
        const std::function<void(const nlohmann::json&)>&,
        const nlohmann::json&, const nlohmann::json&)
    {
        if (endpoint.find("/responses") != std::string::npos)
        {
            send(response_sink, R"({"type":"response.reasoning_summary_text.delta","delta":"thinking"})");
            send(response_sink, R"({"type":"response.output_text.delta","delta":"answer"})");
            send(response_sink, R"({"type":"response.output_item.done","item":{"type":"function_call","call_id":"call_2","name":"read","arguments":"{}"}})");
            finish(response_sink);
            return CompactionResult{json::array(), json{{"state", "unavailable"}}};
        }
        if (!compact)
        {
            send(response_sink, R"({"choices":[{"index":0,"delta":{"reasoning_content":"before "}}]})");
            send(response_sink, R"({"choices":[{"index":0,"delta":{"reasoning_content":"tools"}}]})");
            send(response_sink, R"({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read","arguments":"{\"filePath\":\""}}]}}]})");
            send(response_sink, R"({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"a.ts\"}"}}]}}]})");
            finish(response_sink);
            return CompactionResult{json::array(), json{{"state", "unavailable"}}};
        }

        send(summary_sink, R"({"choices":[{"index":0,"delta":{"content":"sum "}}]})");
        send(summary_sink, R"({"choices":[{"index":0,"delta":{"content":"mary"}}]})");
        finish(summary_sink);

        send(response_sink, R"({"choices":[{"index":0,"delta":{"reasoning_content":"think "}}]})");
        send(response_sink, R"({"choices":[{"index":0,"delta":{"reasoning_content":"more"}}]})");
        send(response_sink, R"({"choices":[{"index":0,"delta":{"content":"reply "}}]})");
        send(response_sink, R"({"choices":[{"index":0,"delta":{"content":"done"}}]})");
        finish(response_sink);

        return CompactionResult{json::array(), json{{"state", "unavailable"}}};
    }
}

int main()
{
    try
    {
        auto registration = sessions_v2::detail::checked_port(event_port::Register{"provider", {}});
        std::vector<event_port::EventPtr> events;
        std::exception_ptr reader_failure;
        std::jthread reader([&]
        {
            try
            {
                for (;;)
                {
                    auto next = event_port::port(event_port::Read{registration});
                    if (next.error)
                    {
                        if (next.error->type == "registration_closed") return;
                        throw sessions_v2::ErrorException(
                            sessions_v2::detail::convert_error<sessions_v2::Error>(std::move(*next.error)));
                    }
                    events.push_back(std::move(*next.value));
                }
            }
            catch (...)
            {
                reader_failure = std::current_exception();
            }
        });

        (void)sessions_v2::detail::run_turn(
            "fixture", "https://api.openai.com/v1/chat/completions", "fixture", sessions_v2::TransportProvider::openai,
            "summary", "", json::object(), json::array(), true,
            json::array({json{{"role", "user"}, {"content", "fixture"}}}));

        (void)sessions_v2::detail::run_turn(
            "fixture", "https://api.openai.com/v1/chat/completions", "fixture", sessions_v2::TransportProvider::openai,
            "summary", "", json::object(), json::array(), false, json::array());

        const json responses_protocol = {{"request", {
            {"stream_content", {{"type", "response.output_text.delta"}, {"path", json::array({"delta"})}}},
            {"stream_reasoning", {{"type", "response.reasoning_summary_text.delta"}, {"path", json::array({"delta"})}}}
        }}};
        const auto responses_turn = sessions_v2::detail::run_turn(
            "fixture", "https://api.openai.com/v1/responses", "fixture", sessions_v2::TransportProvider::openai,
            "summary", "", json::object(), json::array(), false, json::array(),
            {}, {}, {}, json::object(), responses_protocol);
        require(responses_turn.response_output.size() == 1
            && responses_turn.response_output.at(0).value("call_id", "") == "call_2",
            "Responses output_item.done without output_index lost native tool call");

        auto closed = event_port::port(event_port::Close{registration});
        reader.join();
        require(!closed.error, "Provider registration could not be closed");
        if (reader_failure) std::rethrow_exception(reader_failure);

        require(events.size() == 24, "Unexpected provider event count");

        event_at(events, 0, "started");
        event_at(events, 1, "data");
        event_at(events, 2, "data");
        const auto& summary = event_at(events, 3, "summary_snapshot");
        require(summary.data.at("phase") == "summary", "Summary snapshot phase is wrong");
        require(summary.data.at("response") == "summary", "Summary snapshot response is wrong");
        require(summary.data.at("content") == "sum mary", "Summary snapshot is incomplete");
        event_at(events, 4, "finished");

        event_at(events, 5, "data");
        event_at(events, 6, "data");
        const auto& reasoning = event_at(events, 7, "reasoning_snapshot");
        require(reasoning.data.at("response") == "reasoning", "Reasoning snapshot response is wrong");
        require(reasoning.data.at("reasoning") == "think more", "Reasoning snapshot is incomplete");

        // The reasoning snapshot must be published before the first reply delta.
        const auto& first_reply = event_at(events, 8, "data");
        require(first_reply.data.at("response") == "content",
            "Chat Completions content activity was not resolved");
        require(first_reply.data.at("raw").get<std::string>().find("reply ") != std::string::npos,
            "Reasoning snapshot was not emitted before reply");
        event_at(events, 9, "data");

        const auto& content = event_at(events, 10, "content_snapshot");
        require(content.data.at("response") == "content", "Content snapshot response is wrong");
        require(content.data.at("content") == "reply done", "Content snapshot is incomplete");
        event_at(events, 11, "finished");

        // Tool-only deltas must close reasoning *before* the tool parser sees
        // them. Previously reasoning_snapshot was delayed until stream finish.
        event_at(events, 12, "data");
        event_at(events, 13, "data");
        const auto& before_tools = event_at(events, 14, "reasoning_snapshot");
        require(before_tools.data.at("reasoning") == "before tools",
            "Reasoning must be complete when the first tool delta arrives");
        const auto& first_tool_delta = event_at(events, 15, "data");
        require(first_tool_delta.data.at("response") == "tool",
            "Chat Completions tool activity was not resolved via tool DSL");
        require(first_tool_delta.data.at("raw").get<std::string>().find("tool_calls") != std::string::npos,
            "Reasoning snapshot was not emitted before first tool delta");
        event_at(events, 16, "data");
        event_at(events, 17, "finished");

        require(event_at(events, 5, "data").data.at("response") == "reasoning",
            "Chat Completions reasoning activity was not resolved");
        require(event_at(events, 18, "data").data.at("response") == "reasoning",
            "Responses reasoning activity was not resolved from protocol selectors");
        event_at(events, 19, "reasoning_snapshot");
        require(event_at(events, 20, "data").data.at("response") == "content",
            "Responses content activity was not resolved from protocol selectors");
        event_at(events, 21, "content_snapshot");
        require(event_at(events, 22, "data").data.at("response") == "tool",
            "Responses tool activity was not resolved via tool DSL");
        event_at(events, 23, "finished");

        std::cout << "sessions_v2 response snapshot tests passed\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
