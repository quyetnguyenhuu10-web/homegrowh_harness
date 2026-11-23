#include "event_port_fixture.h"
#include <session_v2>
#include <event_port>
#include <error/error.shared_leaf.h>
#include <session_request.contract.h>
#include <nlohmann/json.hpp>
#include <atomic>
#include <cstdlib>
#include <filesystem>
#include <fstream>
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
json load(const char* file)
{
    std::ifstream input(file);
    if (!input)
        throw std::runtime_error("Missing test schema");
    return json::parse(input);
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
                         bool, std::string_view, bool, detail::RequestDispatch*)
{
    auto step = requests.fetch_add(1);
    json messages = history;
    for (const auto& item : current.at("messages"))
        messages.push_back(item);
    if (on_messages)
        on_messages(messages);
    json payload;
    if (step == 0)
    {
        const json calls = {
            {"statusMessage", "Đang kiểm tra batch với các công cụ Native"},
            {"calls",
             json::array({{{"id", "repo"}, {"tool", "SessionPermissions"}, {"data", json::object()}},
                          {{"id", "child-a"},
                           {"tool", "read"},
                           {"data", {{"reads", json::array({{{"filePath", "missing-a.txt"}}})}}}},
                          {{"id", "child-b"},
                           {"tool", "read"},
                           {"data", {{"reads", json::array({{{"filePath", "missing-b.txt"}}})}}}}})}};
        payload = {
            {"choices",
             json::array({{{"index", 0},
                           {"delta",
                            {{"tool_calls",
                              json::array({{{"index", 0},
                                            {"id", "execute-parent"},
                                            {"type", "function"},
                                            {"function",
                                             {{"name", "Execute"}, {"arguments", calls.dump()}}}}})}}}}})}};
    }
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
    std::vector<std::string> child_results;
    std::vector<std::string> child_snapshots;
    std::vector<std::pair<std::string, std::string>> lifecycle;
    std::vector<json> repo_events;
    std::jthread reader(
        [&]
        {
            for (;;)
            {
                auto event = event_port::port(event_port::Read{events});
                if (event.error)
                    return;
                if ((*event.value)->type == "tool_result")
                {
                    results.push_back((*event.value)->data.at("call_id").get<std::string>());
                    lifecycle.emplace_back("parent", results.back());
                }
                if ((*event.value)->type == "tool_batch_result")
                {
                    child_results.push_back((*event.value)->data.at("call_id").get<std::string>());
                    lifecycle.emplace_back("result", child_results.back());
                    if ((*event.value)->data.value("batch_child_id", std::string{}) == "repo")
                        repo_events.push_back(
                            json::parse((*event.value)->data.at("result").at("content").get<std::string>()));
                }
                if ((*event.value)->type == "tool_batch_snapshot")
                {
                    child_snapshots.push_back(
                        (*event.value)->data.at("tool_call").at("id").get<std::string>());
                    lifecycle.emplace_back("snapshot", child_snapshots.back());
                }
            }
        });
    try
    {
        SessionConfig config;
        config.credential_signature = "offline";
        config.model_id = "offline";
        config.endpoint = "https://api.openai.com/v1/chat/completions";
        config.runtime_path = HH_NATIVE_RUNTIME_CONFIG;
        const auto* executor_workspace = std::getenv("HH_TEST_SESSION_TOOL_EXECUTOR_WORKSPACE");
        if (const auto* endpoint = std::getenv("HH_TEST_SESSION_TOOL_EXECUTOR_ENDPOINT"))
        {
            config.tool_executor_endpoint = endpoint;
            config.tool_executor_address = "tool.execution";
        }
        config.context_limit = 128000;
        config.compact_threshold = 100000;
        config.session_current = {
            {"messages", json::array({{{"role", "user"}, {"content", "Search files"}}})}};
        config.tool_definitions = load(HH_BOOTSTRAP_TOOL_SCHEMA);
        config.tool_groups = {{"standard", load(HH_STANDARD_TOOL_SCHEMA)}};
        config.request_protocol = {{"request", {{"endpoint", "chat_completions"}}},
                                   {"history_rules", json::object()},
                                   {"usage_rules", json::object()},
                                   {"tool_result_rules", load(HH_TOOL_RESULT_RULES)}};
        auto session = register_session(withFixtureRequest(std::move(config)));
        auto stage = declare_request(session);
        const auto first = start_request(session, std::move(stage));
        auto ready = wait_request(session);
        while (!ready.model_finished)
        {
            std::this_thread::yield();
            ready = request_status(session);
        }
        require(ready.model_finished && ready.tools_seen == 1 && ready.ready_tools.size() == 1,
                "Execute must expose exactly one provider call");
        approve_tool(session, first, 0);
        require(requests == 1 && request_status(session).tools_completed == 1,
                "Model continued before all tool results were ready");
        complete_request(session, first);
        require(!session.finished(), "Session finished before tool continuation");
        auto stage2 = declare_request(session);
        const auto second = start_request(session, std::move(stage2));
        require(wait_request(session).model_finished, "Continuation did not finish");
        complete_request(session, second);
        require(session.finished() && requests == 2, "Expected exactly one continuation");
        require(continuation.size() == 3 && continuation[1].at("tool_calls").size() == 1 &&
                    continuation[1].at("tool_calls").at(0).at("id") == "execute-parent" &&
                    continuation[2].at("tool_call_id") == "execute-parent",
                "Execute lost its one provider call/result pair");
        const auto model = continuation[2].at("content").get<std::string>();
        if (executor_workspace)
            require(model.find("REMOTE_NATIVE_TOOL_EXECUTION_FIXTURE") != std::string::npos,
                    "Model did not receive the contents read in the Workspace-owned process");
        require(model.find("[repo] SessionPermissions\n") == 0 &&
                    model.find("active_repository") != std::string::npos &&
                    model.find("filesystem_access") != std::string::npos &&
                    model.find("host_loopback") != std::string::npos &&
                    model.find("network_access") != std::string::npos &&
                    model.find("\nread_only:") == std::string::npos &&
                    model.find("additional_writable_directories: none") != std::string::npos &&
                    model.find("write_grants") == std::string::npos &&
                    model.find("filesystem_overrides") != std::string::npos &&
                    model.find("read_execute_roots") == std::string::npos &&
                    model.find("[child-a] read\n") > model.find("[repo] SessionPermissions\n") &&
                    model.find("[child-b] read\n") > model.find("[child-a] read\n") &&
                    model.find("missing-a.txt") != std::string::npos &&
                    model.find("missing-b.txt") != std::string::npos &&
                    model.find("\"results\"") == std::string::npos &&
                    model.find("\"modelText\"") == std::string::npos,
                "Execute must send the native model-projected text, not JSON");
        (void)close_session(std::move(session));
        detail::checked_port(test_event_port(), event_port::Close{events});
        reader.join();
        require(results == std::vector<std::string>{"execute-parent"} &&
                    child_results == std::vector<std::string>{"execute-parent/child/0",
                                                              "execute-parent/child/1",
                                                              "execute-parent/child/2"} &&
                    child_snapshots == child_results,
                "UI-only child events leaked into provider history or lost identity");
        require(lifecycle == std::vector<std::pair<std::string, std::string>>{
                    {"snapshot", "execute-parent/child/0"}, {"result", "execute-parent/child/0"},
                    {"snapshot", "execute-parent/child/1"}, {"snapshot", "execute-parent/child/2"},
                    {"result", "execute-parent/child/1"}, {"result", "execute-parent/child/2"},
                    {"parent", "execute-parent"}},
                "Execute UI snapshot/result order diverged from the native provider pairing");
        require(
            repo_events.size() == 1 && repo_events[0].at("results").at(0).at("ok") == true &&
                repo_events[0].at("results").at(0).at("value").contains("active_repository") &&
                repo_events[0].at("results").at(0).at("value").contains("network_access") &&
                repo_events[0].at("results").at(0).at("value").contains("host_loopback") &&
                repo_events[0].at("results").at(0).at("value").contains("filesystem_access") &&
                !repo_events[0].at("results").at(0).at("value").contains("read_only") &&
                repo_events[0].at("results").at(0).at("value").contains("additional_writable_directories") &&
                repo_events[0]
                    .at("results")
                    .at(0)
                    .at("value")
                    .at("additional_writable_directories")
                    .is_array() &&
                repo_events[0]
                    .at("results")
                    .at(0)
                    .at("value")
                    .at("additional_writable_directories")
                    .empty() &&
                !repo_events[0].at("results").at(0).at("value").contains("write_grants") &&
                repo_events[0].at("results").at(0).at("value").contains("filesystem_overrides") &&
                !repo_events[0].at("results").at(0).at("value").contains("read_execute_roots") &&
                !repo_events[0].at("results").at(0).at("value").contains("repositories") &&
                repo_events[0].at("results").at(0).at("value").contains("modelText"),
            "SessionPermissions must preserve full native result for UI while projecting text to model");
        std::cout << "EXECUTE_NATIVE_BATCH_PASS\n";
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
