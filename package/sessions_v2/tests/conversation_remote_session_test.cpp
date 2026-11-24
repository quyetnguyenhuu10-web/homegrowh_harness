#include <session_v2>
#include <session_request.contract.h>
#include <message_hub/message_hub.h>
#include <Windows.h>

#include <fstream>
#include <iostream>
#include <mutex>
#include <stdexcept>
#include <thread>
#include <vector>

namespace
{
using nlohmann::json;
using namespace sessions_v2;

void require(bool condition, const char* message)
{
    if (!condition)
        throw std::runtime_error(message);
}

template <typename T>
T checked(message_hub::Result<T> result)
{
    if (!result.ok())
        throw std::runtime_error(result.error->message);
    return std::move(*result.value);
}

json load(const char* path)
{
    std::ifstream stream(path);
    require(bool(stream), "Missing schema fixture");
    return json::parse(stream);
}

const json listing = {{"currentConversationId", "caller"},
                      {"conversations", json::array({{{"id", "caller"}, {"title", "Caller"},
                                                       {"status", "active"}}})}};
const json delivery = {{"conversationId", "target"}, {"inputId", "fixture-input"},
                       {"delivery", "admitted"}};
const json issue = {{"source", "fixture_chat"}, {"operation", "SendMessage"},
                    {"type", "permission_error"}, {"message", "Cross-project target rejected"},
                    {"data", json::array({{{"conversationId", "foreign"}}})},
                    {"causes", json::array()}};

// This fixture answers the actual remote executor's Hub packets. It is not a
// replacement Session, Chat implementation, or proof of Chat-side admission.
struct RemoteFixture
{
    const std::string endpoint = R"(\\.\pipe\hh-session-tool-conversation-test-)" +
                                 std::to_string(GetCurrentProcessId());
    message_hub::Server server{message_hub::Config{endpoint, 2}};
    std::unique_ptr<message_hub::Client> client;
    std::string handle;
    std::mutex mutex;
    std::vector<json> executions;
    std::exception_ptr failure;
    std::jthread worker;

    RemoteFixture()
    {
        checked(server.start());
        client = checked(message_hub::Client::connect(endpoint));
        handle = checked(client->register_address("tool.execution"));
        worker = std::jthread([this](std::stop_token stop)
        {
            try
            {
                while (!stop.stop_requested())
                {
                    auto received = client->receive(handle);
                    if (stop.stop_requested())
                        break;
                    const auto message = checked(std::move(received));
                    if (message.kind != message_hub::MessageKind::data)
                        continue;
                    const auto packet = json::parse(message.payload.begin(), message.payload.end());
                    require(packet.at("version") == 1, "Wrong executor version");
                    json value = true;
                    if (packet.at("operation") == "execute")
                    {
                        const auto& call = packet.at("call");
                        const auto& function = call.at("function");
                        const auto args = json::parse(function.at("arguments").get<std::string>());
                        json content;
                        if (function.at("name") == "ListConversations")
                        {
                            require(args == json::object(), "List arguments changed");
                            content = listing;
                        }
                        else if (function.at("name") == "SendMessage")
                            content = args.at("conversationId") == "foreign"
                                ? json{{"status", "error"}, {"value", nullptr}, {"error", issue}}
                                : delivery;
                        else
                            throw std::runtime_error("Unexpected remote execution");
                        {
                            std::lock_guard lock(mutex);
                            executions.push_back(packet);
                        }
                        value = {{"tool_call", call},
                                 {"result_message", {{"role", "tool"}, {"tool_call_id", call.at("id")},
                                                     {"content", content.dump()}}}};
                    }
                    else
                        require(packet.at("operation") == "finish", "Unexpected executor operation");
                    const auto reply = json{{"version", 1}, {"id", packet.at("id")},
                                            {"operation", "executed"}, {"events", json::array()},
                                            {"value", value}, {"error", nullptr}}.dump();
                    checked(client->send(packet.at("id").get<std::string>(),
                        std::span(reinterpret_cast<const std::uint8_t*>(reply.data()), reply.size())));
                }
            }
            catch (...)
            {
                failure = std::current_exception();
                // Disconnect the owned route so a waiting Session receives
                // a real transport failure rather than hanging on the fixture.
                client->close();
            }
        });
    }
    ~RemoteFixture()
    {
        stop();
    }
    void stop()
    {
        if (!worker.joinable())
            return;
        worker.request_stop();
        (void)client->unregister(handle); // wake the blocking receive
        worker.join();
        client->close();
        server.stop();
    }
    std::vector<json> take()
    {
        std::lock_guard lock(mutex);
        auto result = std::move(executions);
        executions.clear();
        return result;
    }
};

struct Scenario
{
    std::string name;
    json args;
    json continuation;
    unsigned requests = 0;
};
Scenario* scenario = nullptr;

json child(const char* id, const char* tool, json args)
{
    return {{"id", id}, {"tool", tool}, {"data", std::move(args)}};
}

json batch(std::initializer_list<json> children)
{
    return {{"statusMessage", "Conversation routing fixture"}, {"calls", json::array(children)}};
}

CompactionResult fixture_request(const std::string&, TransportProvider, const std::string&, const std::string&,
    std::string_view, std::string_view, const json& current, const json&, bool, const json& history,
    EventSink sink, EventSink, CompactionResponse*, const std::function<void(const json&)>& on_messages,
    const json&, const json&, bool, std::string_view, bool, detail::RequestDispatch*)
{
    auto messages = history;
    for (const auto& message : current.at("messages"))
        messages.push_back(message);
    if (on_messages)
        on_messages(messages);
    json delta;
    if (scenario->requests++ == 0)
        delta = {{"tool_calls", json::array({{{"index", 0}, {"id", "conversation-parent"},
            {"type", "function"}, {"function", {{"name", scenario->name},
                                                 {"arguments", scenario->args.dump()}}}}})}};
    else
    {
        scenario->continuation = messages;
        delta = {{"content", "done"}};
    }
    const json payload = {{"choices", json::array({{{"index", 0}, {"delta", std::move(delta)}}})}};
    require(!sink.on_event(sink.context, payload.dump()).error, "Provider event failed");
    require(!sink.on_finished(sink.context).error, "Provider finish failed");
    return {std::move(messages), {{"context", 100}}};
}

SessionConfig config(const RemoteFixture& remote, bool direct = false)
{
    SessionConfig value;
    value.credential_signature = "offline";
    value.model_id = "offline";
    value.endpoint = "https://api.openai.com/v1/chat/completions";
    value.runtime_path = HH_NATIVE_RUNTIME_CONFIG;
    value.tool_executor_endpoint = remote.endpoint;
    value.tool_executor_address = "tool.execution";
    value.context_limit = 128000;
    value.compact_threshold = 100000;
    value.history = json::array();
    value.session_current = {{"messages", json::array({{{"role", "user"}, {"content", "fixture"}}})}};
    value.tool_definitions = load(HH_BOOTSTRAP_TOOL_SCHEMA);
    auto standard = load(HH_STANDARD_TOOL_SCHEMA);
    if (direct)
    {
        // A direct call still needs an explicitly advertised definition.
        // Production bootstrap exposes only Execute and ToolCatalog.
        for (const auto& definition : standard)
            if (definition.at("function").at("name") == "ListConversations" ||
                definition.at("function").at("name") == "SendMessage")
                value.tool_definitions.push_back(definition);
    }
    else
        value.tool_groups = {{"standard", std::move(standard)},
                             {"extension", load(HH_EXTENSION_TOOL_SCHEMA)}};
    value.request_protocol = {{"request", {{"endpoint", "chat_completions"}}},
                              {"history_rules", json::object()}, {"usage_rules", json::object()},
                              {"tool_result_rules", load(HH_TOOL_RESULT_RULES)}};
    value.request_runner = &fixture_request;
    return value;
}

std::pair<std::uint64_t, std::string> run(RemoteFixture& remote, Scenario& current,
                                         const json& staged = nullptr, bool direct = false)
{
    scenario = &current;
    auto session = register_session(config(remote, direct));
    auto stage = declare_request(session);
    const auto turn = start_request(session, std::move(stage));
    const auto ready = wait_request(session);
    require(ready.next_tool.has_value() && ready.next_tool->at("ready") == true,
            "Conversation tool did not become ready");
    if (!staged.is_null())
        submit_external_tool_result(session, turn, 0, "conversation-parent", current.name, staged);
    approve_tool(session, turn, 0);
    // After the only ready tool is accepted, wait_request blocks for actual
    // provider completion. No status polling or sleeps.
    require(wait_request(session).model_finished, "Provider request did not finish");
    complete_request(session, turn);
    auto next = declare_request(session);
    const auto next_turn = start_request(session, std::move(next));
    require(wait_request(session).model_finished, "Provider continuation did not finish");
    complete_request(session, next_turn);
    require(session.finished(), "Session did not finish");
    (void)close_session(std::move(session));
    require(current.requests == 2, "Unexpected provider request count");
    const auto& messages = current.continuation;
    require(messages.size() == 3 && messages.at(1).at("tool_calls").size() == 1 &&
            messages.at(1).at("tool_calls").at(0).at("id") == "conversation-parent" &&
            messages.at(2).at("tool_call_id") == "conversation-parent",
            "Conversation child leaked into provider history or changed provider identity");
    return {turn, messages.at(2).at("content").get<std::string>()};
}

void check_request(const json& request, std::uint64_t turn, const char* id,
                   const char* name, const json& args, const char* lane)
{
    require(request.at("turn_id") == std::to_string(turn) && request.at("tool_index") == "0" &&
            request.at("lane") == lane, "Remote executor coordinates changed");
    const auto& call = request.at("call");
    require(call.at("id") == id && call.at("function").at("name") == name &&
            json::parse(call.at("function").at("arguments").get<std::string>()) == args,
            "Remote executor lost original canonical call identity or arguments");
}
} // namespace

int main()
{
    try
    {
        RemoteFixture remote;
        const json send = {{"conversationId", "target"}, {"text", "message"}};
        const json foreign = {{"conversationId", "foreign"}, {"text", "message"}};
        Scenario execute{"Execute", batch({child("list", "ListConversations", json::object()),
                                            child("send", "SendMessage", send),
                                            child("denied", "SendMessage", foreign)})};
        const auto [turn, text] = run(remote, execute);
        auto calls = remote.take();
        require(calls.size() == 3, "Conversation-only Execute did not reach the remote executor exactly once per child");
        check_request(calls[0], turn, "conversation-parent/child/0", "ListConversations", json::object(), "batch");
        check_request(calls[1], turn, "conversation-parent/child/1", "SendMessage", send, "batch");
        check_request(calls[2], turn, "conversation-parent/child/2", "SendMessage", foreign, "batch");
        require(text.find("[list] ListConversations") != std::string::npos &&
                text.find("currentConversationId: caller") != std::string::npos &&
                text.find("[send] SendMessage") != std::string::npos &&
                text.find("admission does not prove") != std::string::npos &&
                text.find("Cross-project target rejected") != std::string::npos,
                "Model-facing conversation result lost its original value/error or receipt meaning");

        Scenario direct{"ListConversations", json::object()};
        const auto [direct_turn, direct_text] = run(remote, direct, nullptr, true);
        calls = remote.take();
        require(calls.size() == 1 && direct_text.find("ListConversations") == 0,
                "Direct advertised conversation tool did not execute");
        check_request(calls[0], direct_turn, "conversation-parent", "ListConversations", json::object(), "ordinary");

        Scenario direct_send{"SendMessage", send};
        const auto [direct_send_turn, direct_send_text] = run(remote, direct_send, nullptr, true);
        calls = remote.take();
        require(calls.size() == 1 && direct_send_text.find("admission does not prove") != std::string::npos,
                "Direct advertised SendMessage did not preserve admission semantics");
        check_request(calls[0], direct_send_turn, "conversation-parent", "SendMessage", send, "ordinary");

        Scenario legacy{"Execute", batch({child("list", "ListConversations", json::object()),
                                          child("send", "SendMessage", send)})};
        const json staged = {{"value", {{"results", json::array({
            {{"id", "list"}, {"value", listing}, {"error", nullptr}},
            {{"id", "send"}, {"value", delivery}, {"error", nullptr}}})}}},
            {"error", nullptr}};
        const auto legacy_result = run(remote, legacy, staged);
        require(remote.take().empty() && legacy_result.second.find("admission does not prove") != std::string::npos,
                "Legacy trusted stage was dispatched again or lost model text");

        Scenario mixed_external{"Execute", batch({child("extension", "ExtensionList", json::object()),
                                                   child("list", "ListConversations", json::object())})};
        const json extension_stage = {{"value", {{"results", json::array({
            {{"id", "extension"}, {"value", json::array()}, {"error", nullptr}}})}}},
            {"error", nullptr}};
        const auto [mixed_external_turn, mixed_external_text] = run(remote, mixed_external, extension_stage);
        calls = remote.take();
        require(calls.size() == 1 && mixed_external_text.find("[extension] ExtensionList") != std::string::npos &&
                mixed_external_text.find("[list] ListConversations") != std::string::npos,
                "External-only batch did not separate staged extension and remote conversation");
        check_request(calls[0], mixed_external_turn, "conversation-parent/child/1",
                      "ListConversations", json::object(), "batch");

        Scenario mixed{"Execute", batch({child("list", "ListConversations", json::object()),
                                         child("read", "read", json::object())})};
        const auto mixed_result = run(remote, mixed);
        require(remote.take().empty() &&
                mixed_result.second.find("external-control-only Execute batch") != std::string::npos,
                "Mixed external/ordinary batch executed a child or lost validation error");

        remote.stop();
        if (remote.failure)
            std::rethrow_exception(remote.failure);
        std::cout << "conversation_remote_session: PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << "conversation_remote_session: FAIL: " << error.what() << '\n';
        return 1;
    }
}
