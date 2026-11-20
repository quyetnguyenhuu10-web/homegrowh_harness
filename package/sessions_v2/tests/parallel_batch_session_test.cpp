#include "event_port_fixture.h"
#include <session_v2>
#include <event_port>
#include <error/error.shared_leaf.h>
#include <session_request.contract.h>
#include <nlohmann/json.hpp>
#include <atomic>
#include <filesystem>
#include <iostream>
#include <stdexcept>
#include <thread>
#include <vector>

namespace
{
using json = nlohmann::json;
std::atomic<unsigned> requests{0};
json continuation = json::array();
void require(bool ok, const char* msg)
{
    if (!ok)
        throw std::runtime_error(msg);
}
} // namespace
namespace sessions_v2
{
CompactionResult fixture_compact_history(const std::string&, TransportProvider, const std::string&,
                                 const std::string&, std::string_view, const json&, EventSink, const json&,
                                 const json&, std::string_view)
{
    throw std::runtime_error("Unexpected compaction");
}
CompactionResult fixture_request(const std::string&, TransportProvider, const std::string&, const std::string&,
                         std::string_view, std::string_view, const json& current, const json&, bool,
                         const json& history, EventSink sink, EventSink, CompactionResponse*,
                         const std::function<void(const json&)>& on_messages, const json&, const json&,
                         const std::filesystem::path&, bool, std::string_view, bool, detail::RequestDispatch*)
{
    auto step = requests.fetch_add(1);
    json messages = history;
    for (const auto& item : current.at("messages"))
        messages.push_back(item);
    if (on_messages)
        on_messages(messages);
    json payload;
    if (step == 0)
        payload = {
            {"choices",
             json::array({{{"index", 0},
                           {"delta",
                            {{"tool_calls",
                              json::array({{{"index", 0},
                                            {"id", "batch-read"},
                                            {"type", "function"},
                                            {"function", {{"name", "read"}, {"arguments", "{}"}}}},
                                           {{"index", 1},
                                            {"id", "batch-grep"},
                                            {"type", "function"},
                                            {"function", {{"name", "grep"}, {"arguments", "{}"}}}}})}}}}})}};
    else
    {
        continuation = messages;
        payload = {{"choices", json::array({{{"index", 0}, {"delta", {{"content", "done"}}}}})}};
    }
    require(!sink.on_event(sink.context, payload.dump()).error, "Mock provider event failed");
    require(!sink.on_finished(sink.context).error, "Mock provider finish failed");
    return {std::move(messages), {{"context", 500}}};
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
    using namespace sessions_v2;
    auto events = detail::checked_port(test_event_port(), event_port::Register{"sessions_v2", {}});
    std::vector<std::string> results;
    std::jthread reader(
        [&]
        {
            for (;;)
            {
                auto event = event_port::port(event_port::Read{events});
                if (event.error)
                    return;
                if ((*event.value)->type == "tool_result")
                    results.push_back((*event.value)->data.at("call_id").get<std::string>());
            }
        });
    try
    {
        SessionConfig config;
        config.credential_signature = "offline";
        config.model_id = "offline";
        config.endpoint = "https://api.openai.com/v1/chat/completions";
        config.workspace_path = std::filesystem::temp_directory_path();
        config.runtime_path = HH_NATIVE_RUNTIME_CONFIG;
        config.context_limit = 128000;
        config.compact_threshold = 100000;
        config.session_current = {
            {"messages", json::array({{{"role", "user"}, {"content", "Search files"}}})}};
        config.tool_definitions = json::array(
            {{{"type", "function"},
              {"function", {{"name", "read"}, {"description", "Read"}, {"parameters", json::object()}}}},
             {{"type", "function"},
              {"function", {{"name", "grep"}, {"description", "Search"}, {"parameters", json::object()}}}}});
        config.request_protocol = {
            {"request", {{"endpoint", "chat_completions"}}},
            {"history_rules", json::object()},
            {"usage_rules", json::object()},
            {"tool_result_rules", {{"rules", json::array()}, {"remove_fields", json::array()}}}};
        auto session = register_session(withFixtureRequest(std::move(config)));
        auto stage = declare_request(session);
        const auto first = start_request(session, std::move(stage));
        auto ready = wait_request(session);
        while (!ready.model_finished)
        {
            std::this_thread::yield();
            ready = request_status(session);
        }
        require(ready.model_finished && ready.tools_seen == 2 && ready.ready_tools.size() == 2,
                "Two provider calls were not exposed");
        approve_tools(session, first, {0, 1});
        require(requests == 1 && request_status(session).tools_completed == 2,
                "Model continued before all tool results were ready");
        complete_request(session, first);
        require(!session.finished(), "Session finished before tool continuation");
        auto stage2 = declare_request(session);
        const auto second = start_request(session, std::move(stage2));
        require(wait_request(session).model_finished, "Continuation did not finish");
        complete_request(session, second);
        require(session.finished() && requests == 2, "Expected exactly one continuation");
        require(continuation.size() == 4 && continuation[1].at("tool_calls").size() == 2 &&
                    continuation[2].at("tool_call_id") == "batch-read" &&
                    continuation[3].at("tool_call_id") == "batch-grep",
                "Calls/results not paired once in original provider order");
        (void)close_session(std::move(session));
        detail::checked_port(test_event_port(), event_port::Close{events});
        reader.join();
        require(results == std::vector<std::string>{"batch-read", "batch-grep"},
                "Result events have incorrect IDs or order");
        std::cout << "PARALLEL_BATCH_PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        detail::checked_port(test_event_port(), event_port::Close{events});
        reader.join();
        std::cerr << error.what() << '\n';
        return 1;
    }
}
