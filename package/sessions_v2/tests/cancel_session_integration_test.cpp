#include "event_port_fixture.h"
#include <session_v2>
#include <session_request.contract.h>
#include <event_port>
#include <error/error.shared_leaf.h>
#include <atomic>
#include <chrono>
#include <exception>
#include <filesystem>
#include <iostream>
#include <stdexcept>
#include <thread>
#include <vector>

namespace
{
using json = nlohmann::json;
void require(bool condition, const char* why)
{
    if (!condition)
        throw std::runtime_error(why);
}
} // namespace

// A provider that announces a real function call then keeps its HTTP request
// in flight until cancellation. No network, credentials or tool execution.
namespace sessions_v2
{
CompactionResult fixture_compact_history(const std::string&, TransportProvider, const std::string&,
                                 const std::string&, std::string_view, const json&, EventSink, const json&,
                                 const json&, std::string_view)
{
    throw std::runtime_error("Compaction was not requested");
}

CompactionResult fixture_request(const std::string&, TransportProvider, const std::string&, const std::string&,
                         std::string_view, std::string_view, const json&, const json&, bool, const json&,
                         EventSink response_sink, EventSink, CompactionResponse*,
                         const std::function<void(const json&)>&, const json&, const json&,
                         const std::filesystem::path&, bool, std::string_view, bool, detail::RequestDispatch*)
{
    const std::string event =
        R"({"type":"response.output_item.done","output_index":0,"item":{"type":"function_call","call_id":"call_pending","name":"read","arguments":"{}"}})";
    const auto delivered = response_sink.on_event(response_sink.context, std::string(event));
    if (delivered.error)
        throw std::runtime_error("Provider tool event failed");
    for (int attempt = 0; attempt < 4000; ++attempt)
    {
        if (response_sink.stop_token.stop_requested())
            throw ErrorException(
                Error{"sessions_v2", "mock_request", "cancelled", "Mock provider was stopped", {}, {}});
        std::this_thread::sleep_for(std::chrono::milliseconds(2));
    }
    throw std::runtime_error("Mock provider cancellation was not delivered");
}
} // namespace sessions_v2


// The native Session owns one deterministic provider port per instance.
// Tests never replace globally linked production Request implementations.
static sessions_v2::SessionConfig withFixtureRequest(sessions_v2::SessionConfig value)
{
    value.request_runner = &sessions_v2::fixture_request;
    return value;
}

int main()
{
    try
    {
        std::vector<event_port::EventPtr> events;
        std::atomic<bool> snapshot_seen{false};
        std::exception_ptr reader_error;
        auto registration = sessions_v2::detail::checked_port(test_event_port(), event_port::Register{"sessions_v2", {}});
        std::jthread reader(
            [&]
            {
                try
                {
                    for (;;)
                    {
                        auto event = event_port::port(event_port::Read{registration});
                        if (event.error)
                        {
                            if (event.error->type == "registration_closed")
                                return;
                            throw std::runtime_error(event.error->message);
                        }
                        if ((*event.value)->type == "tool_snapshot" &&
                            (*event.value)->data.at("tool_call").at("id") == "call_pending")
                            snapshot_seen.store(true);
                        events.push_back(std::move(*event.value));
                    }
                }
                catch (...)
                {
                    reader_error = std::current_exception();
                }
            });

        sessions_v2::SessionConfig config;
        config.credential_signature = "fixture";
        config.model_id = "fixture";
        config.endpoint = "https://api.openai.com/v1/responses";
        config.workspace_path = std::filesystem::temp_directory_path();
        config.runtime_path = HH_NATIVE_RUNTIME_CONFIG;
        config.context_limit = 128000;
        config.compact_threshold = 100000;
        config.history = json::array();
        config.session_current = {
            {"messages", json::array({{{"role", "user"}, {"content", "cancel test"}}})}};
        config.tool_definitions = json::array(
            {{{"type", "function"},
              {"function",
               {{"name", "read"},
                {"parameters",
                 {{"type", "object"}, {"properties", json::object()}, {"additionalProperties", false}}}}}}});
        config.request_protocol = {
            {"request", {{"endpoint", "responses"}}},
            {"history_rules", json::object()},
            {"usage_rules", json::object()},
            {"tool_result_rules", {{"rules", json::array()}, {"remove_fields", json::array()}}}};
        auto session = sessions_v2::register_session(withFixtureRequest(std::move(config)));
        auto stage = sessions_v2::declare_request(session);
        (void)sessions_v2::start_request(session, std::move(stage));
        const auto limit = std::chrono::steady_clock::now() + std::chrono::seconds(6);
        while (!snapshot_seen.load() && std::chrono::steady_clock::now() < limit)
            std::this_thread::sleep_for(std::chrono::milliseconds(5));
        require(snapshot_seen.load(), "Streaming tool call was never observed");
        require(sessions_v2::cancel_session(session), "Initial cancellation must win");
        require(!sessions_v2::cancel_session(session), "Repeated cancel must be idempotent");
        const auto generated = sessions_v2::finalize_cancelled_tool_results(session);
        require(generated == 1, "Exactly one unmatched tool must be finalized");
        require(sessions_v2::finalize_cancelled_tool_results(session) == 0,
                "Repeated finalization must not duplicate an emitted result");
        (void)sessions_v2::close_session(std::move(session));

        sessions_v2::detail::checked_port(test_event_port(), event_port::Close{registration});
        reader.join();
        if (reader_error)
            std::rethrow_exception(reader_error);
        std::size_t results = 0;
        for (const auto& event : events)
        {
            if (event->type != "tool_result")
                continue;
            require(event->data.at("call_id") == "call_pending" &&
                        event->data.at("result").at("tool_call_id") == "call_pending",
                    "Wrong result correlation");
            const auto content = json::parse(event->data.at("result").at("content").get<std::string>());
            require(content.at("results").at(0).at("error").at("message") == "Chưa có kết quả",
                    "Cancellation tool output missing");
            ++results;
        }
        require(results == 1, "Session cancellation must emit one tool_result event");
        std::cout << "Session cancel with live provider tool call PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
