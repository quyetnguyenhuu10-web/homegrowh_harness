#include <session_v2>
#include <request/request.h>
#include <tool/mcp_catalog.h>
#include <event_port>
#include <error/event_port.h>
#include <message_hub/message_hub.h>
#include <Windows.h>
#include <atomic>
#include <fstream>
#include <iostream>
#include <mutex>
#include <thread>

namespace {
using nlohmann::json;
std::vector<json> definitions_seen, currents_seen;
std::atomic<unsigned> requests{0};
void check(bool condition, const char* message) { if (!condition) throw std::runtime_error(message); }
json load(const char* path) { std::ifstream stream(path); return json::parse(stream); }
std::string alias(const json& definitions, const std::string& server) {
    for (const auto& item : definitions) if (item.at("function").value("description", std::string{}).starts_with("[MCP " + server + "]"))
        return item.at("function").at("name");
    return {};
}
struct McpFixture {
    message_hub::Server server;
    std::unique_ptr<message_hub::Client> client;
    std::string handle;
    std::jthread worker;
    std::mutex mutex;
    std::vector<json> received;
    std::exception_ptr failure;
    explicit McpFixture(const std::string& endpoint) : server(message_hub::Config{endpoint, 2}) {
        check(server.start().ok(), "Hub fixture could not start");
        auto opened = message_hub::Client::connect(endpoint); check(opened.ok(), "Hub fixture could not connect");
        client = std::move(*opened.value);
        auto registered = client->register_address("fixture.mcp"); check(registered.ok(), "Hub address registration failed");
        handle = *registered.value;
        worker = std::jthread([this](std::stop_token stop) {
            try { while (!stop.stop_requested()) {
                auto packet = client->receive(handle, 100);
                if (!packet.ok()) { if (packet.error->type == "timeout") continue; if (stop.stop_requested()) break; throw std::runtime_error(packet.error->message); }
                if (packet.value->kind != message_hub::MessageKind::data) continue;
                const auto request = json::parse(packet.value->payload.begin(), packet.value->payload.end());
                { std::lock_guard lock(mutex); received.push_back(request); }
                const auto method = request.at("method").get<std::string>();
                json value, error;
                if (method == "list") value = {{"servers", json::array({{{"id", "a"}, {"connected", true}}, {{"id", "b"}, {"connected", true}}})}};
                else if (method == "tools") {
                    const auto id = request.at("server_id").get<std::string>();
                    if (id != "a" && id != "b") error = {{"source", "fixture_mcp"}, {"operation", "tools"}, {"type", "not_connected"},
                        {"message", "Disconnected fixture"}, {"data", json::array({{{"server_id", id}, {"native_detail", 42}}})}, {"causes", json::array()}};
                    else value = {{"server_id", id}, {"server_name", "Fixture " + id},
                        {"generation", "generation-1"}, {"tools", json::array({
                        {{"name", "echo"}, {"inputSchema", {{"type", "object"}}}}
                    })}};
                } else { check(method == "call", "Unexpected MCP operation"); value = {{"content", json::array({{{"type", "text"}, {"text", "routed-to-a"}}})}}; }
                const auto bytes = json{{"version", 1}, {"id", request.at("id")}, {"result", {{"value", value}, {"error", error}}}}.dump();
                check(client->send(request.at("reply_address"), std::span<const std::uint8_t>(reinterpret_cast<const std::uint8_t*>(bytes.data()), bytes.size())).ok(), "Fixture could not reply");
            } } catch (...) { failure = std::current_exception(); }
        });
    }
    ~McpFixture() { worker.request_stop(); client->close(); worker.join(); server.stop(); }
};
struct Events {
    event_port::Registration registration;
    std::vector<event_port::EventPtr> values;
    std::jthread reader;
    Events() : registration(sessions_v2::detail::checked_port(event_port::Register{"sessions_v2", {}})) {
        reader = std::jthread([this] { for (;;) { auto item = event_port::port(event_port::Read{registration}); if (item.error) break; values.push_back(std::move(*item.value)); } });
    }
    void close() { if (reader.joinable()) { (void)event_port::port(event_port::Close{registration}); reader.join(); } }
    ~Events() { close(); }
};
}

namespace sessions_v2 {
CompactionResult compact_history(const std::string&, TransportProvider, const std::string&, const std::string&,
    std::string_view, const json&, EventSink, const json&, const json&) { throw std::runtime_error("Unexpected compaction"); }
CompactionResult request(const std::string&, TransportProvider, const std::string&, const std::string&,
    std::string_view, std::string_view, const json& current, const json& definitions, bool, const json&, EventSink sink,
    EventSink, CompactionResponse*, const std::function<void(const json&)>& on_messages,
    const json&, const json&, const std::filesystem::path&, bool) {
    const auto step = requests.fetch_add(1);
    definitions_seen.push_back(definitions); currents_seen.push_back(current);
    if (on_messages) on_messages(json::array({{{"role", "user"}, {"content", "fixture"}}}));
    std::string name, arguments;
    switch (step) {
    case 0: name = "ListMcp"; arguments = "{}"; break;
    case 1: name = "LoadMcp"; arguments = R"({"servers":["a"]})"; break;
    case 2: name = alias(definitions, "a"); check(!name.empty(), "Selected MCP tool not visible to next model request"); arguments = R"({"text":"hello"})"; break;
    case 3: name = "LoadMcp"; arguments = R"({"servers":["a","b"]})"; break;
    case 4: name = "LoadMcp"; arguments = R"({"servers":["c"]})"; break;
    case 5: name = "LoadMcp"; arguments = "{}"; break;
    default: break;
    }
    const auto event = name.empty() ? json{{"choices", json::array({{{"index", 0}, {"delta", {{"content", "finished"}}}}})}}
        : json{{"choices", json::array({{{"index", 0}, {"delta", {{"tool_calls", json::array({
            {{"index", 0}, {"id", "mcp-call-" + std::to_string(step)}, {"type", "function"}, {"function", {{"name", name}, {"arguments", arguments}}}}
        })}}}}})}};
    check(!sink.on_event(sink.context, event.dump()).error, "Provider event failed");
    check(!sink.on_finished(sink.context).error, "Provider finish failed");
    return {json::array(), {{"context", 180}}};
}
}

int main() {
    try {
        using namespace sessions_v2;
        // Selection is always explicit; rejecting one snapshot cannot mutate the active catalog.
        const auto call = [](const json& args) { return json{{"function", {{"arguments", args.dump()}}}}; };
        for (const auto& invalid : {json::object(), json{{"servers", json::array()}}, json{{"servers", {"a", "a"}}}, json{{"servers", "all"}}})
            check(!detail::selected_mcp_ids(call(invalid)), "Implicit/all/duplicate MCP selection accepted");
        check(detail::selected_mcp_ids(call({{"servers", {"a", "b"}}})).value->size() == 2, "Explicit multiple MCP selection rejected");
        const auto good = json{{"server_id", "a"}, {"server_name", "Fixture a"},
            {"generation", "1"}, {"tools", json::array({{{"name", "echo"}, {"inputSchema", {{"type", "object"}}}}})}};
        auto imported = detail::import_mcp_tools(json::array({good}), json::object(), json::array()); check(imported && imported.value->size() == 1, "Catalog import failed");
        check(detail::mcp_event_origin(*imported.value, "read").is_null(), "Non-MCP tool received an MCP identity");
        check(detail::mcp_event_origins(*imported.value).contains("LoadMcp"), "MCP manager identity is missing");
        auto updated = good; updated["generation"] = "2";
        auto reload = detail::import_mcp_tools(json::array({updated}), *imported.value, json::array());
        check(reload && reload.value->begin().key() == imported.value->begin().key() && reload.value->begin().value().at("generation") == "2", "Reload changed stable alias or kept stale generation");
        auto bad = good; bad["server_id"] = "b"; bad["tools"][0].erase("inputSchema");
        check(!detail::import_mcp_tools(json::array({updated, bad}), *imported.value, json::array()) && imported.value->begin().value().at("generation") == "1", "Failed batch mutated active tools");

        const auto endpoint = R"(\\.\pipe\hh-mcp-session-)" + std::to_string(GetCurrentProcessId());
        McpFixture fixture(endpoint); Events events;
        SessionConfig config; config.credential_signature = "offline"; config.model_id = "offline";
        config.endpoint = "http://127.0.0.1/v1/chat/completions"; config.workspace_path = std::filesystem::temp_directory_path();
        config.runtime_path = HH_NATIVE_RUNTIME_CONFIG; config.context_limit = 128000; config.compact_threshold = 100000;
        config.history = json::array(); config.session_current = {{"messages", json::array({{{"role", "user"}, {"content", "fixture"}}})}};
        config.tool_definitions = load(HH_BOOTSTRAP_TOOL_SCHEMA); config.mcp_endpoint = endpoint; config.mcp_address = "fixture.mcp";
        config.request_protocol = {{"request", {{"endpoint", "chat_completions"}}}, {"history_rules", json::object()}, {"usage_rules", json::object()},
            {"tool_result_rules", {{"rules", json::array()}, {"remove_fields", json::array()}}}};
        auto session = register_session(std::move(config));
        for (unsigned step = 0; step < 7; ++step) {
            auto stage = declare_request(session); auto turn = start_request(session, std::move(stage)); auto status = wait_request(session);
            if (step < 6) { check(status.next_tool.has_value(), "MCP tool call missing"); approve_tool(session, turn, 0); }
            while (!status.model_finished) status = wait_request(session);
            complete_request(session, turn);
        }
        check(session.finished(), "MCP Session did not finish"); (void)close_session(std::move(session)); events.close();
        check(alias(definitions_seen[0], "a").empty() && alias(definitions_seen[1], "a").empty(), "MCP exposed before load");
        check(!alias(definitions_seen[2], "a").empty() && alias(definitions_seen[2], "b").empty(), "Single-server load expanded to all");
        check(!alias(definitions_seen[4], "a").empty() && !alias(definitions_seen[4], "b").empty(), "Multiple explicit MCPs were not loaded");
        check(definitions_seen[4] == definitions_seen[5] && definitions_seen[5] == definitions_seen[6], "Failed load changed model tool definitions");
        unsigned calls = 0, results = 0, errors = 0, ready = 0, snapshots = 0;
        const auto verify_origin = [](const json& event, const std::string& call_id) {
            check(call_id.starts_with("mcp-call-"), "MCP event lost provider call identity");
            const auto step = std::stoul(call_id.substr(9));
            const auto& origin = event.at("origin");
            check(origin.at("kind") == "mcp", "MCP event has no explicit origin kind");
            if (step == 2) {
                check(origin == json{{"kind", "mcp"}, {"server_id", "a"}, {"server_name", "Fixture a"},
                    {"generation", "generation-1"}, {"tool_name", "echo"}}, "MCP route identity was lost");
            } else {
                const auto name = step == 0 ? "ListMcp" : "LoadMcp";
                check(origin == json{{"kind", "mcp"}, {"role", "manager"},
                    {"tool_name", name}}, "MCP manager identity is incorrect");
            }
        };
        for (const auto& event : events.values) {
            if (event->type == "tool_snapshot" && event->data.at("ready") == true) {
                verify_origin(event->data, event->data.at("tool_call").at("id")); ++snapshots;
            }
            if (event->type == "tool_ready") {
                verify_origin(event->data, event->data.at("tool_call").at("id")); ++ready;
            }
            if (event->type == "tool_call") {
                verify_origin(event->data, event->data.at("call_id")); ++calls;
            }
            if (event->type == "tool_result") {
                check(event->data.at("call_id") == "mcp-call-" + std::to_string(results), "MCP result lost correlation");
                verify_origin(event->data, event->data.at("call_id")); ++results;
                check(!event->data.at("result").contains("origin"), "MCP metadata leaked into canonical tool result");
            }
            if (event->type == "mcp_error") {
                verify_origin(event->data, event->data.at("call_id")); ++errors;
            }
        }
        check(calls == 6 && results == 6 && errors == 2 && ready == 6 && snapshots == 6,
            "Missing MCP identity on streamed, canonical or error events");
        std::vector<std::string> selected;
        { std::lock_guard lock(fixture.mutex); for (const auto& packet : fixture.received) {
            if (packet.at("method") == "tools") selected.push_back(packet.at("server_id"));
            if (packet.at("method") == "call") check(packet.at("server_id") == "a" && packet.at("name") == "echo" && packet.at("arguments").at("text") == "hello", "MCP alias routed incorrectly");
        } }
        check(selected == std::vector<std::string>{"a", "a", "b", "c"}, "Load queried an unselected MCP");
        check(currents_seen[5].dump().find("native_detail") != std::string::npos, "MCP error root data lost from model result");
        check(!fixture.failure, "Hub fixture failed");
        std::cout << "Selective MCP Session load, next-request definitions, routing and errors PASS\n"; return 0;
    } catch (const std::exception& error) { std::cerr << error.what() << '\n'; return 1; }
}
