#include "event_port_fixture.h"
#include <session_v2>
#include <session_request.contract.h>
#include <tool/mcp_catalog.h>
#include <tool/mcp_exchange.h>
#include <event_port>
#include <error/error.shared_leaf.h>
#include <message_hub/message_hub.h>
#include <Windows.h>
#include <atomic>
#include <chrono>
#include <fstream>
#include <iostream>
#include <limits>
#include <mutex>
#include <thread>

namespace
{
using nlohmann::json;
std::vector<json> definitions_seen, currents_seen;
std::atomic<unsigned> requests{0};
bool direct_execute_mode = false;
std::string direct_mcp_alias;
void check(bool condition, const char* message)
{
    if (!condition)
        throw std::runtime_error(message);
}
json load(const char* path)
{
    std::ifstream stream(path);
    return json::parse(stream);
}
std::string alias(const json& definitions, const std::string& server)
{
    for (const auto& item : definitions)
        if (item.at("function").value("description", std::string{}).starts_with("[MCP " + server + "]"))
            return item.at("function").at("name");
    return {};
}
struct McpFixture
{
    message_hub::Server server;
    std::unique_ptr<message_hub::Client> client;
    std::string handle;
    std::jthread worker;
    std::mutex mutex;
    std::vector<json> received;
    std::exception_ptr failure;
    explicit McpFixture(const std::string& endpoint) : server(message_hub::Config{endpoint, 2})
    {
        check(server.start().ok(), "Hub fixture could not start");
        auto opened = message_hub::Client::connect(endpoint);
        check(opened.ok(), "Hub fixture could not connect");
        client = std::move(*opened.value);
        auto registered = client->register_address("fixture.mcp");
        check(registered.ok(), "Hub address registration failed");
        handle = *registered.value;
        worker = std::jthread(
            [this](std::stop_token stop)
            {
                try
                {
                    while (!stop.stop_requested())
                    {
                        auto packet = client->receive(handle, 100);
                        if (!packet.ok())
                        {
                            if (packet.error->type == "timeout")
                                continue;
                            if (stop.stop_requested())
                                break;
                            throw std::runtime_error(packet.error->message);
                        }
                        if (packet.value->kind != message_hub::MessageKind::data)
                            continue;
                        const auto request =
                            json::parse(packet.value->payload.begin(), packet.value->payload.end());
                        {
                            std::lock_guard lock(mutex);
                            received.push_back(request);
                        }
                        const auto method = request.at("method").get<std::string>();
                        json value, error;
                        if (method == "list")
                            value = {{"servers", json::array({{{"id", "a"}, {"connected", true}},
                                                              {{"id", "b"}, {"connected", true}}})}};
                        else if (method == "tools")
                        {
                            const auto id = request.at("server_id").get<std::string>();
                            if (id != "a" && id != "b")
                                error = {{"source", "fixture_mcp"},
                                         {"operation", "tools"},
                                         {"type", "not_connected"},
                                         {"message", "Disconnected fixture"},
                                         {"data", json::array({{{"server_id", id}, {"native_detail", 42}}})},
                                         {"causes", json::array()}};
                            else
                                value = {{"server_id", id},
                                         {"server_name", "Fixture " + id},
                                         {"generation", "generation-1"},
                                         {"tools", json::array({{{"name", "echo"},
                                                                 {"inputSchema", {{"type", "object"}}}}})}};
                        }
                        else
                        {
                            check(method == "call" || method == "silent" || method == "delayed",
                                  "Unexpected MCP operation");
                            if (method == "silent")
                                continue;
                            if (method == "delayed")
                                std::this_thread::sleep_for(std::chrono::milliseconds(150));
                            value = {{"content", json::array({{{"type", "text"}, {"text", "routed-to-a"}}})}};
                        }
                        const auto bytes = json{{"version", 1},
                                                {"id", request.at("id")},
                                                {"result", {{"value", value}, {"error", error}}}}
                                               .dump();
                        check(
                            client
                                ->send(request.at("reply_address"),
                                       std::span<const std::uint8_t>(
                                           reinterpret_cast<const std::uint8_t*>(bytes.data()), bytes.size()))
                                .ok(),
                            "Fixture could not reply");
                    }
                }
                catch (...)
                {
                    failure = std::current_exception();
                }
            });
    }
    ~McpFixture()
    {
        worker.request_stop();
        client->close();
        worker.join();
        server.stop();
    }
};
struct Events
{
    event_port::Registration registration;
    std::vector<event_port::EventPtr> values;
    std::jthread reader;
    Events() : registration(sessions_v2::detail::checked_port(test_event_port(), event_port::Register{"sessions_v2", {}}))
    {
        reader = std::jthread(
            [this]
            {
                for (;;)
                {
                    auto item = event_port::port(event_port::Read{registration});
                    if (item.error)
                        break;
                    values.push_back(std::move(*item.value));
                }
            });
    }
    void close()
    {
        if (reader.joinable())
        {
            (void)event_port::port(event_port::Close{registration});
            reader.join();
        }
    }
    ~Events() { close(); }
};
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
                         std::string_view, std::string_view, const json& current, const json& definitions,
                         bool, const json&, EventSink sink, EventSink, CompactionResponse*,
                         const std::function<void(const json&)>& on_messages, const json&, const json&,
                         const std::filesystem::path&, bool, std::string_view, bool, detail::RequestDispatch*)
{
    const auto step = requests.fetch_add(1);
    definitions_seen.push_back(definitions);
    currents_seen.push_back(current);
    if (on_messages)
        on_messages(json::array({{{"role", "user"}, {"content", "fixture"}}}));
    if (direct_execute_mode)
    {
        std::string name, arguments;
        if (step == 0)
        {
            name = "Execute";
            arguments =
                json{{"calls",
                      json::array(
                          {{{"id", "direct"}, {"tool", direct_mcp_alias}, {"data", {{"text", "hello"}}}}})}}
                    .dump();
        }
        else
        {
            const auto& text = current.at("messages").at(1).at("content").get_ref<const std::string&>();
            check(text.starts_with("[direct] " + direct_mcp_alias + "\n") &&
                      text.find("routed-to-a") != std::string::npos &&
                      text.find("\"results\"") == std::string::npos,
                  "Direct MCP alias must return concise model text without ToolCatalog");
        }
        const auto event =
            name.empty()
                ? json{{"choices", json::array({{{"index", 0}, {"delta", {{"content", "finished"}}}}})}}
                : json{{"choices",
                        json::array(
                            {{{"index", 0},
                              {"delta",
                               {{"tool_calls",
                                 json::array(
                                     {{{"index", 0},
                                       {"id", "direct-mcp"},
                                       {"type", "function"},
                                       {"function", {{"name", name}, {"arguments", arguments}}}}})}}}}})}};
        check(!sink.on_event(sink.context, event.dump()).error, "Direct MCP provider event failed");
        check(!sink.on_finished(sink.context).error, "Direct MCP provider finish failed");
        return {json::array(), {{"context", 180}}};
    }
    std::string name, arguments;
    switch (step)
    {
    case 0:
        name = "ToolCatalog";
        arguments = R"({"action":"list_mcp"})";
        break;
    case 1:
        name = "ToolCatalog";
        arguments = R"({"action":"mcp","servers":["a"]})";
        break;
    case 2:
    {
        const auto projected = current.at("messages").at(1).at("content").get<std::string>();
        const std::string marker = "ToolCatalog\nFull result and tool schemas (JSON):\n";
        check(projected.starts_with(marker), "ToolCatalog must project readable text containing JSON");
        const auto loaded = json::parse(projected.substr(marker.size()));
        const auto discovered = loaded.at("definitions").at(0).at("function").at("name").get<std::string>();
        check(discovered.starts_with("mcp_"), "ToolCatalog result omitted full original tool definition");
        name = "Execute";
        arguments =
            json{{"calls",
                  json::array({{{"id", "echo"}, {"tool", discovered}, {"data", {{"text", "hello"}}}}})}}
                .dump();
        break;
    }
    case 3:
    {
        bool saw = false;
        for (const auto& message : current.at("messages"))
            if (message.is_object() && message.value("role", std::string{}) == "tool" &&
                message.value("tool_call_id", std::string{}) == "mcp-call-2")
            {
                const auto text = message.at("content").get<std::string>();
                check(text.starts_with("[echo] mcp_") && text.find("routed-to-a") != std::string::npos &&
                          text.find("\"results\"") == std::string::npos,
                      ("Execute model context must preserve MCP text, not JSON: " + text).c_str());
                saw = true;
            }
        check(saw, "Missing projected Execute result in MCP model context");
        name = "ToolCatalog";
        arguments = R"({"action":"mcp","servers":["a","b"]})";
        break;
    }
    case 4:
        name = "ToolCatalog";
        arguments = R"({"action":"mcp","servers":["c"]})";
        break;
    case 5:
        name = "ToolCatalog";
        arguments = R"({"action":"mcp"})";
        break;
    default:
        break;
    }
    const auto event =
        name.empty()
            ? json{{"choices", json::array({{{"index", 0}, {"delta", {{"content", "finished"}}}}})}}
            : json{
                  {"choices",
                   json::array(
                       {{{"index", 0},
                         {"delta",
                          {{"tool_calls",
                            json::array({{{"index", 0},
                                          {"id", "mcp-call-" + std::to_string(step)},
                                          {"type", "function"},
                                          {"function", {{"name", name}, {"arguments", arguments}}}}})}}}}})}};
    check(!sink.on_event(sink.context, event.dump()).error, "Provider event failed");
    check(!sink.on_finished(sink.context).error, "Provider finish failed");
    return {json::array(), {{"context", 180}}};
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
        using namespace sessions_v2;
        // Selection is always explicit; rejecting one snapshot cannot mutate the active catalog.
        const auto call = [](const json& args) { return json{{"function", {{"arguments", args.dump()}}}}; };
        for (const auto& invalid : {json::object(), json{{"servers", json::array()}},
                                    json{{"servers", {"a", "a"}}}, json{{"servers", "all"}}})
            check(!detail::selected_mcp_ids(call(invalid)), "Implicit/all/duplicate MCP selection accepted");
        check(detail::selected_mcp_ids(call({{"servers", {"a", "b"}}})).value->size() == 2,
              "Explicit multiple MCP selection rejected");
        const auto good =
            json{{"server_id", "a"},
                 {"server_name", "Fixture a"},
                 {"generation", "1"},
                 {"tools", json::array({{{"name", "echo"}, {"inputSchema", {{"type", "object"}}}}})}};
        auto imported = detail::import_mcp_tools(json::array({good}), json::object(), json::array());
        check(imported && imported.value->size() == 1, "Catalog import failed");
        direct_mcp_alias = imported.value->begin().key();
        check(detail::mcp_event_origin(*imported.value, "read").is_null(),
              "Non-MCP tool received an MCP identity");
        check(detail::mcp_event_origins(*imported.value).contains("LoadMcp"),
              "MCP manager identity is missing");
        auto updated = good;
        updated["generation"] = "2";
        auto reload = detail::import_mcp_tools(json::array({updated}), *imported.value, json::array());
        check(reload && reload.value->begin().key() == imported.value->begin().key() &&
                  reload.value->begin().value().at("generation") == "2",
              "Reload changed stable alias or kept stale generation");
        auto bad = good;
        bad["server_id"] = "b";
        bad["tools"][0].erase("inputSchema");
        check(!detail::import_mcp_tools(json::array({updated, bad}), *imported.value, json::array()) &&
                  imported.value->begin().value().at("generation") == "1",
              "Failed batch mutated active tools");

        const auto endpoint = R"(\\.\pipe\hh-mcp-session-)" + std::to_string(GetCurrentProcessId());
        McpFixture fixture(endpoint);
        Events events;
        const auto timed = detail::mcp_exchange(endpoint, "fixture.mcp", {{"method", "silent"}},
                                                30, {}, &message_hub::Client::connect);
        check(!timed && timed.error->type == "timeout",
              "MCP exchange must stop waiting at Session V2 tool result timeout");
        const auto unlimited = detail::mcp_exchange(endpoint, "fixture.mcp", {{"method", "delayed"}},
                                                    (std::numeric_limits<std::uint32_t>::max)(), {},
                                                    &message_hub::Client::connect);
        check(unlimited && unlimited.value->at("content").is_array(),
              "Unlimited Session V2 tool result timeout must await MCP response");
        SessionConfig config;
        config.credential_signature = "offline";
        config.model_id = "offline";
        config.endpoint = "http://127.0.0.1/v1/chat/completions";
        config.workspace_path = std::filesystem::temp_directory_path();
        config.runtime_path = HH_NATIVE_RUNTIME_CONFIG;
        config.context_limit = 128000;
        config.compact_threshold = 100000;
        config.history = json::array();
        config.session_current = {{"messages", json::array({{{"role", "user"}, {"content", "fixture"}}})}};
        config.tool_definitions = load(HH_BOOTSTRAP_TOOL_SCHEMA);
        config.mcp_endpoint = endpoint;
        config.mcp_address = "fixture.mcp";
        config.request_protocol = {{"request", {{"endpoint", "chat_completions"}}},
                                   {"history_rules", json::object()},
                                   {"usage_rules", json::object()},
                                   {"tool_result_rules", load(HH_TOOL_RESULT_RULES)}};
        auto session = register_session(withFixtureRequest(std::move(config)));
        for (unsigned step = 0; step < 7; ++step)
        {
            auto stage = declare_request(session);
            auto turn = start_request(session, std::move(stage));
            auto status = wait_request(session);
            if (step < 6)
            {
                check(status.next_tool.has_value(), "MCP tool call missing");
                approve_tool(session, turn, 0);
            }
            while (!status.model_finished)
                status = wait_request(session);
            complete_request(session, turn);
        }
        check(session.finished(), "MCP Session did not finish");
        (void)close_session(std::move(session));
        events.close();
        check(alias(definitions_seen[0], "a").empty() && alias(definitions_seen[1], "a").empty(),
              "MCP exposed before load");
        for (const auto& definitions : definitions_seen)
        {
            check(definitions == definitions_seen[0] && alias(definitions, "a").empty() &&
                      alias(definitions, "b").empty(),
                  "MCP loads must never change provider tool definitions");
        }
        unsigned calls = 0, results = 0, errors = 0, ready = 0, snapshots = 0;
        unsigned child_snapshots = 0, child_results = 0;
        const json expected_origin{{"kind", "mcp"},
                                   {"server_id", "a"},
                                   {"server_name", "Fixture a"},
                                   {"generation", "generation-1"},
                                   {"tool_name", "echo"}};
        for (const auto& event : events.values)
        {
            if (event->type == "tool_snapshot" && event->data.at("ready") == true)
            {
                ++snapshots;
            }
            if (event->type == "tool_ready")
            {
                ++ready;
            }
            if (event->type == "tool_call")
            {
                check(event->data.at("call_id") == "mcp-call-" + std::to_string(calls),
                      "One provider call was not retained per request");
                ++calls;
            }
            if (event->type == "tool_result")
            {
                check(event->data.at("call_id") == "mcp-call-" + std::to_string(results),
                      "MCP result lost correlation");
                ++results;
                check(!event->data.at("result").contains("origin"),
                      "MCP metadata leaked into canonical tool result");
            }
            if (event->type == "tool_batch_snapshot")
            {
                ++child_snapshots;
                check(event->data.at("batch_parent_call_id") == "mcp-call-2" &&
                          event->data.at("origin") == expected_origin,
                      "Execute child UI snapshot lost trusted MCP route");
            }
            if (event->type == "tool_batch_result")
            {
                ++child_results;
                check(event->data.at("batch_parent_call_id") == "mcp-call-2" &&
                          event->data.at("origin") == expected_origin,
                      "Execute child UI result lost trusted MCP route");
            }
            if (event->type == "mcp_error")
                ++errors;
        }
        check(calls == 6 && results == 6 && errors >= 1 && ready == 6 && snapshots == 6 &&
                  child_snapshots == 1 && child_results == 1,
              "Expected six provider pairs and one Execute MCP child UI pair");
        std::vector<std::string> selected;
        {
            std::lock_guard lock(fixture.mutex);
            for (const auto& packet : fixture.received)
            {
                if (packet.at("method") == "tools")
                    selected.push_back(packet.at("server_id"));
                if (packet.at("method") == "call")
                    check(packet.at("server_id") == "a" && packet.at("name") == "echo" &&
                              packet.at("arguments").at("text") == "hello",
                          "MCP alias routed incorrectly");
            }
        }
        check(selected == std::vector<std::string>{"a", "a", "b", "c"},
              "ToolCatalog queried an unselected MCP");
        check(currents_seen[5].dump().find("native_detail") != std::string::npos,
              "MCP error root data lost from model result");
        check(!fixture.failure, "Hub fixture failed");
        // A brand-new Session knows NO MCP aliases. Execute resolves the
        // connected alias on demand, without a preceding ToolCatalog call.
        std::size_t observed_requests = 0;
        {
            std::lock_guard lock(fixture.mutex);
            observed_requests = fixture.received.size();
        }
        direct_execute_mode = true;
        requests.store(0);
        Events direct_events;
        SessionConfig direct;
        direct.credential_signature = "offline";
        direct.model_id = "offline";
        direct.endpoint = "http://127.0.0.1/v1/chat/completions";
        direct.workspace_path = std::filesystem::temp_directory_path();
        direct.runtime_path = HH_NATIVE_RUNTIME_CONFIG;
        direct.context_limit = 128000;
        direct.compact_threshold = 100000;
        direct.history = json::array();
        direct.session_current = {
            {"messages", json::array({{{"role", "user"}, {"content", "direct fixture"}}})}};
        direct.tool_definitions = load(HH_BOOTSTRAP_TOOL_SCHEMA);
        direct.mcp_endpoint = endpoint;
        direct.mcp_address = "fixture.mcp";
        direct.request_protocol = {{"request", {{"endpoint", "chat_completions"}}},
                                   {"history_rules", json::object()},
                                   {"usage_rules", json::object()},
                                   {"tool_result_rules", load(HH_TOOL_RESULT_RULES)}};
        auto direct_session = register_session(withFixtureRequest(std::move(direct)));
        for (unsigned step = 0; step < 2; ++step)
        {
            auto stage = declare_request(direct_session);
            auto turn = start_request(direct_session, std::move(stage));
            auto status = wait_request(direct_session);
            if (step == 0)
            {
                check(status.next_tool.has_value(), "Direct MCP Execute was not ready");
                approve_tool(direct_session, turn, 0);
            }
            else
                check(!status.next_tool.has_value(), "Unexpected direct MCP tool");
            while (!status.model_finished)
                status = wait_request(direct_session);
            complete_request(direct_session, turn);
        }
        check(direct_session.finished(), "Direct MCP session did not finish");
        (void)close_session(std::move(direct_session));
        direct_events.close();
        bool list_seen = false, tools_seen = false, call_seen = false;
        {
            std::lock_guard lock(fixture.mutex);
            for (std::size_t i = observed_requests; i < fixture.received.size(); ++i)
            {
                const auto& packet = fixture.received[i];
                if (packet.at("method") == "list")
                    list_seen = true;
                if (packet.at("method") == "tools")
                    tools_seen = true;
                if (packet.at("method") == "call")
                    call_seen = true;
            }
        }
        check(list_seen && tools_seen && call_seen,
              "Execute did not resolve connected MCP alias without ToolCatalog");
        check(!fixture.failure, "Direct MCP fixture failed");
        std::cout << "Selective MCP ToolCatalog and direct Execute without ToolCatalog PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
