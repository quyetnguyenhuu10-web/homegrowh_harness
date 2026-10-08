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

    void send(provider::EventSink sink, std::string raw)
    {
        require(sink.on_event != nullptr, "Missing provider event callback");
        auto result = sink.on_event(sink.context, std::move(raw));
        require(!result.error, "Provider event callback failed");
    }

    void finish(provider::EventSink sink)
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

namespace sessions
{
    provider::CompactionResult compact_history(
        const std::string&, provider::Provider, const std::string&, const std::string&,
        std::string_view, const nlohmann::json&, provider::EventSink)
    {
        throw std::runtime_error("compact_history is not used by the turn snapshot fixture");
    }

    provider::CompactionResult request(
        const std::string&, provider::Provider, const std::string&, const std::string&,
        std::string_view, const nlohmann::json&, const nlohmann::json&, bool compact,
        const nlohmann::json&, provider::EventSink response_sink,
        provider::EventSink summary_sink, provider::CompactionResponse*,
        const std::function<void(const nlohmann::json&)>&)
    {
        if (!compact)
        {
            send(response_sink, R"({"choices":[{"index":0,"delta":{"reasoning_content":"before "}}]})");
            send(response_sink, R"({"choices":[{"index":0,"delta":{"reasoning_content":"tools"}}]})");
            send(response_sink, R"({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read","arguments":"{\"filePath\":\""}}]}}]})");
            send(response_sink, R"({"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"a.ts\"}"}}]}}]})");
            finish(response_sink);
            return provider::CompactionResult{json::array(), provider::UsageState::unavailable};
        }

        send(summary_sink, R"({"choices":[{"index":0,"delta":{"content":"sum "}}]})");
        send(summary_sink, R"({"choices":[{"index":0,"delta":{"content":"mary"}}]})");
        finish(summary_sink);

        send(response_sink, R"({"choices":[{"index":0,"delta":{"reasoning_content":"think "}}]})");
        send(response_sink, R"({"choices":[{"index":0,"delta":{"reasoning_content":"more"}}]})");
        send(response_sink, R"({"choices":[{"index":0,"delta":{"content":"reply "}}]})");
        send(response_sink, R"({"choices":[{"index":0,"delta":{"content":"done"}}]})");
        finish(response_sink);

        return provider::CompactionResult{json::array(), provider::UsageState::unavailable};
    }
}

int main()
{
    try
    {
        auto registration = sessions::detail::checked_port(event_port::Register{"provider", {}});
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
                        throw sessions::ErrorException(
                            sessions::detail::convert_error<sessions::Error>(std::move(*next.error)));
                    }
                    events.push_back(std::move(*next.value));
                }
            }
            catch (...)
            {
                reader_failure = std::current_exception();
            }
        });

        (void)sessions::detail::run_turn(
            "fixture", "unused", "fixture", provider::Provider::openai,
            "summary", json::object(), json::array(), true,
            json::array({json{{"role", "user"}, {"content", "fixture"}}}));

        (void)sessions::detail::run_turn(
            "fixture", "unused", "fixture", provider::Provider::openai,
            "summary", json::object(), json::array(), false, json::array());

        auto closed = event_port::port(event_port::Close{registration});
        reader.join();
        require(!closed.error, "Provider registration could not be closed");
        if (reader_failure) std::rethrow_exception(reader_failure);

        require(events.size() == 18, "Unexpected provider event count");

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
        require(first_tool_delta.data.at("raw").get<std::string>().find("tool_calls") != std::string::npos,
            "Reasoning snapshot was not emitted before first tool delta");
        event_at(events, 16, "data");
        event_at(events, 17, "finished");

        std::cout << "sessions response snapshot tests passed\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
