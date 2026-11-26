#include "event_port_fixture.h"
#include <session_v2>
#include <session_request.contract.h>
#include <event_port>
#include <error/error.shared_leaf.h>
#include "command.h"

#include <atomic>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <mutex>
#include <stdexcept>
#include <thread>
#include <vector>

namespace
{
using nlohmann::json;
std::atomic<unsigned> requests{0};
std::atomic<bool> probe_unloaded{false};
std::atomic<bool> probe_mixed{false};
std::mutex observations_mutex;
std::vector<json> observed_currents;

void require(bool condition, const char* message)
{
    if (!condition)
        throw std::runtime_error(message);
}
json load(const char* path)
{
    std::ifstream file(path);
    require(bool(file), "Tool definitions cannot be read");
    return json::parse(file);
}
void emit(sessions_v2::EventSink sink, const json& payload)
{
    auto result = sink.on_event(sink.context, payload.dump());
    require(!result.error, "Provider event failed");
}
void rejected(auto&& operation)
{
    bool valid = false;
    try
    {
        operation();
    }
    catch (const sessions_v2::ErrorException& error)
    {
        valid = error.error().source == "sessions_v2" && error.error().operation == "tool_control" &&
                error.error().type == "validation_error";
    }
    require(valid, "Wrong external handoff must reject without failing the Session");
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
                         const json&, EventSink sink, EventSink, CompactionResponse*,
                         const std::function<void(const json&)>& on_messages, const json&, const json&,
                         bool, std::string_view, bool, detail::RequestDispatch*)
{
    const auto request_index = requests.fetch_add(1);
    {
        std::lock_guard lock(observations_mutex);
        observed_currents.push_back(current);
    }
    if (on_messages)
        on_messages(json::array({{{"role", "user"}, {"content", "fixture"}}}));
    if (probe_unloaded)
    {
        emit(sink,
             {{"choices",
               json::array({{{"index", 0},
                             {"delta",
                              {{"tool_calls",
                                json::array({{{"index", 0},
                                              {"id", "ext-forbidden-top-level"},
                                              {"type", "function"},
                                              {"function",
                                               {{"name", "ExtensionDeploy"},
                                                {"arguments",
                                                 R"({"extensionId":"sample","install":true})"}}}}})}}}}})}});
    }
    else if (probe_mixed && request_index == 0)
    {
        emit(
            sink,
            {{"choices",
              json::array(
                  {{{"index", 0},
                    {"delta",
                     {{"tool_calls",
                       json::array(
                           {{{"index", 0},
                             {"id", "ext-mixed"},
                             {"type", "function"},
                             {"function",
                              {{"name", "Execute"},
                               {"arguments",
                                R"({"statusMessage":"Đang kiểm tra phân tách Extension","calls":[{"id":"test","tool":"TerminalRun","data":{"commands":["echo must-not-run"]}},{"id":"list","tool":"ExtensionList","data":{}}]})"}}}}})}}}}})}});
    }
    else if (request_index == 0)
    {
        emit(
            sink,
            {{"choices",
              json::array(
                  {{{"index", 0},
                    {"delta",
                     {{"tool_calls",
                       json::array(
                           {{{"index", 0},
                             {"id", "ext-batch"},
                             {"type", "function"},
                             {"function",
                              {{"name", "Execute"},
                               {"arguments",
                                R"({"statusMessage":"Đang kiểm tra batch Extension","calls":[{"id":"deploy","tool":"ExtensionDeploy","data":{"extensionId":"sample","install":true}},{"id":"list","tool":"ExtensionList","data":{}},{"id":"failed-deploy","tool":"ExtensionDeploy","data":{"extensionId":"sample","install":true}}]})"}}}}})}}}}})}});
    }
    else
        emit(sink, {{"choices", json::array({{{"index", 0}, {"delta", {{"content", "finished"}}}}})}});
    auto result = sink.on_finished(sink.context);
    require(!result.error, "Provider finish failed");
    return {json::array(), {{"context", 100}}};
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
    {
        using sessions_v2_runtime::CommandOpcode;
        using sessions_v2_runtime::decode_command;
        const nlohmann::json wire = nlohmann::json::array(
            {1,
             17,
             {{"turn_id", 4},
              {"tool_index", 0},
              {"tool_call_id", "ext-id"},
              {"tool_name", "ExtensionList"},
              {"result", {{"value", {{"extensions", nlohmann::json::array()}}}, {"error", nullptr}}}}});
        auto decoded = decode_command(nlohmann::json::to_cbor(wire));
        require(decoded.opcode == CommandOpcode::external_tool_result,
                "Native command opcode 17 did not decode");
        auto invalid_wire = wire;
        invalid_wire.at(2).erase("tool_call_id");
        bool invalid_rejected = false;
        try
        {
            (void)decode_command(nlohmann::json::to_cbor(invalid_wire));
        }
        catch (const std::invalid_argument&)
        {
            invalid_rejected = true;
        }
        require(invalid_rejected, "Missing handoff correlation ID was accepted by wire decoder");
    }
    auto registration = detail::checked_port(test_event_port(), event_port::Register{"sessions_v2", {}});
    std::exception_ptr reader_error;
    std::vector<json> result_events;
    std::vector<json> child_result_events;
    std::vector<json> child_snapshot_events;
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
                            break;
                        throw std::runtime_error(event.error->message);
                    }
                    if ((*event.value)->type == "tool_result")
                        result_events.push_back((*event.value)->data);
                    if ((*event.value)->type == "tool_batch_result")
                        child_result_events.push_back((*event.value)->data);
                    if ((*event.value)->type == "tool_batch_snapshot")
                        child_snapshot_events.push_back((*event.value)->data);
                }
            }
            catch (...)
            {
                reader_error = std::current_exception();
            }
        });
    try
    {
        SessionConfig config;
        config.credential_signature = "offline";
        config.model_id = "offline";
        config.endpoint = "https://api.openai.com/v1/chat/completions";
        config.runtime_path = HH_NATIVE_RUNTIME_CONFIG;
        config.context_limit = 128000;
        config.compact_threshold = 100000;
        config.history = json::array();
        config.session_current = {{"messages", json::array({{{"role", "user"}, {"content", "fixture"}}})}};
        config.tool_definitions = load(HH_BOOTSTRAP_TOOL_SCHEMA);
        config.tool_groups = {{"extension", load(HH_EXTENSION_TOOL_SCHEMA)}};
        config.request_protocol = {{"request", {{"endpoint", "chat_completions"}}},
                                   {"history_rules", json::object()},
                                   {"usage_rules", json::object()},
                                   {"tool_result_rules", load(HH_TOOL_RESULT_RULES)}};
        // Only the two provider-facing tools are advertised. Calling a native
        // tool as a TOP-LEVEL provider function must still be rejected;
        // Execute can call that same native tool with no Load.
        {
            probe_unloaded = true;
            auto unloaded = register_session(withFixtureRequest(SessionConfig(config)));
            auto stage = declare_request(unloaded);
            (void)start_request(unloaded, std::move(stage));
            bool rejected_unloaded = false;
            try
            {
                (void)wait_request(unloaded);
            }
            catch (const std::exception&)
            {
                rejected_unloaded = true;
            }
            require(rejected_unloaded, "Unadvertised top-level extension tool was accepted");
            (void)close_session(std::move(unloaded));
            probe_unloaded = false;
        }
        requests.store(0);
        {
            std::lock_guard lock(observations_mutex);
            observed_currents.clear();
        }
        auto mixed_config = config;
        // Only native catalog membership is needed; the invalid mixed batch
        // must be rejected before TerminalRun or ExtensionList is dispatched.
        mixed_config.tool_groups["standard"] =
            json::array({{{"type", "function"},
                          {"function",
                           {{"name", "TerminalRun"},
                            {"description", "Test-only unavailable execution target"},
                            {"parameters", {{"type", "object"}, {"properties", json::object()}}}}}}});
        auto session = register_session(withFixtureRequest(std::move(config)));
        auto stage = declare_request(session);
        const auto turn = start_request(session, std::move(stage));
        const auto deploy_success = json{{"value",
                                          {{"extensionId", "sample"},
                                           {"published", true},
                                           {"installed", false},
                                           {"entries", json::array()}}},
                                         {"error", nullptr}};
        const auto list_success = json{{"value", json::array({{{"id", "sample"},
                                                               {"name", "Sample Extension"},
                                                               {"version", "1.2.3"},
                                                               {"installed", true},
                                                               {"capability", "models.register"},
                                                               {"view", "service.models"},
                                                               {"description", "Offline model provider"}},
                                                              {{"id", "other"},
                                                               {"name", "Other Extension"},
                                                               {"version", "0.9.0"},
                                                               {"installed", false},
                                                               {"capability", "workspace"},
                                                               {"view", "right.panel"}}})},
                                       {"error", nullptr}};
        const json error{{"source", "extension_host"},
                         {"operation", "deploy"},
                         {"type", "not_installed"},
                         {"message", "Extension is not installed"},
                         {"data", json::array({{{"extensionId", "sample"}}})},
                         {"causes", json::array()}};
        const auto failure = json{{"value", nullptr}, {"error", error}};
        const auto status = wait_request(session);
        require(status.turn_id == turn && status.next_tool.has_value() &&
                    status.next_tool->at("tool_index") == 0,
                "Expected one Execute provider call for three extension children");
        const json batched{
            {"value",
             {{"results",
               json::array({{{"id", "deploy"}, {"value", deploy_success.at("value")}, {"error", nullptr}},
                            {{"id", "list"}, {"value", list_success.at("value")}, {"error", nullptr}},
                            {{"id", "failed-deploy"}, {"value", nullptr}, {"error", error}}})}}},
            {"error", nullptr}};
        rejected([&] { approve_tool(session, turn, 0); });
        rejected([&] { submit_external_tool_result(session, turn + 1, 0, "ext-batch", "Execute", batched); });
        rejected([&] { submit_external_tool_result(session, turn, 1, "ext-batch", "Execute", batched); });
        rejected([&] { submit_external_tool_result(session, turn, 0, "wrong-id", "Execute", batched); });
        rejected([&]
                 { submit_external_tool_result(session, turn, 0, "ext-batch", "ExtensionList", batched); });
        rejected(
            [&]
            {
                submit_external_tool_result(session, turn, 0, "ext-batch", "Execute",
                                            {{"value", json::object()}, {"error", error}});
            });
        submit_external_tool_result(session, turn, 0, "ext-batch", "Execute", batched);
        rejected([&] { submit_external_tool_result(session, turn, 0, "ext-batch", "Execute", batched); });
        approve_tool(session, turn, 0);
        rejected([&] { submit_external_tool_result(session, turn, 0, "ext-batch", "Execute", batched); });
        require(wait_request(session).model_finished, "First provider request did not finish");
        complete_request(session, turn);
        auto next_stage = declare_request(session);
        const auto next_turn = start_request(session, std::move(next_stage));
        require(wait_request(session).model_finished, "Continuation did not finish");
        complete_request(session, next_turn);
        (void)close_session(std::move(session));
        probe_mixed = true;
        requests.store(0);
        auto mixed = register_session(withFixtureRequest(std::move(mixed_config)));
        auto mixed_stage = declare_request(mixed);
        const auto mixed_turn = start_request(mixed, std::move(mixed_stage));
        const auto mixed_status = wait_request(mixed);
        require(mixed_status.next_tool.has_value() && mixed_status.next_tool->at("tool_index") == 0,
                "Mixed Execute must reach ordinary native tool approval");
        // The invalid batch has no trusted Host result: approval must return
        // a real tool_result, not throw a tool_control validation_error.
        approve_tool(mixed, mixed_turn, 0);
        require(wait_request(mixed).model_finished,
                "Mixed Execute rejection must leave the provider request alive");
        complete_request(mixed, mixed_turn);
        auto mixed_next = declare_request(mixed);
        const auto mixed_next_turn = start_request(mixed, std::move(mixed_next));
        require(wait_request(mixed).model_finished,
                "Provider did not continue after mixed Execute tool_result");
        complete_request(mixed, mixed_next_turn);
        (void)close_session(std::move(mixed));
        detail::checked_port(test_event_port(), event_port::Close{registration});
        reader.join();
        if (reader_error)
            std::rethrow_exception(reader_error);
        require(requests == 2 && result_events.size() == 2,
                "Each Execute must emit exactly one paired provider result");
        require(child_snapshot_events.size() == 3 && child_result_events.size() == 3,
                "Three extension children did not reach UI-only status events");
        const char* const names[] = {"ExtensionDeploy", "ExtensionList", "ExtensionDeploy"};
        for (std::size_t index = 0; index < 3; ++index)
        {
            const auto id = "ext-batch/child/" + std::to_string(index);
            require(child_snapshot_events.at(index).at("tool_call").at("id") == id &&
                        child_snapshot_events.at(index).at("tool_call").at("function").at("name") ==
                            names[index] &&
                        child_result_events.at(index).at("call_id") == id &&
                        child_result_events.at(index).at("result").at("tool_call_id") == id,
                    "Extension child lost its original UI tool identity");
            const auto body =
                json::parse(child_result_events.at(index).at("result").at("content").get<std::string>());
            if (index == 0)
                require(body == deploy_success.at("value"), "ExtensionDeploy changed Host data");
            if (index == 1)
                require(body == list_success.at("value"), "ExtensionList changed Host data");
            if (index == 2)
                require(body.at("error") == error, "Failed ExtensionDeploy lost six-field HHError");
        }
        require(result_events.at(0).at("call_id") == "ext-batch" &&
                    result_events.at(0).at("result").at("tool_call_id") == "ext-batch",
                "Provider received phantom child tool results");
        const auto raw = json::parse(result_events.at(0).at("result").at("content").get<std::string>());
        require(raw.at("results").size() == 3 && raw.at("results").at(2).at("error") == error,
                "Provider Execute result lost the failed Host child");
        require(observed_currents.size() == 4, "Provider continuation is missing");
        const auto& messages = observed_currents.at(1).at("messages");
        require(messages.size() == 2 && messages.at(0).at("tool_calls").size() == 1 &&
                    messages.at(1).at("tool_call_id") == "ext-batch",
                "Provider history must contain one correlated Execute pair");
        const auto& mixed_result = result_events.at(1);
        require(mixed_result.at("call_id") == "ext-mixed" &&
                    mixed_result.at("result").at("tool_call_id") == "ext-mixed",
                "Mixed Execute lost the provider call identity");
        const auto mixed_error = json::parse(mixed_result.at("result").at("content").get<std::string>());
        require(mixed_error.at("status") == "error" &&
                    mixed_error.at("error").at("source") == "sessions_v2" &&
                    mixed_error.at("error").at("operation") == "execute" &&
                    mixed_error.at("error").at("type") == "validation_error" &&
                    mixed_error.at("error").at("message").get<std::string>().find(
                        "external-control-only Execute batch") != std::string::npos,
                "Mixed Execute did not explain extension-only calls to the model");
        const auto& mixed_messages = observed_currents.at(3).at("messages");
        require(mixed_messages.size() == 2 &&
                    mixed_messages.at(0).at("tool_calls").at(0).at("id") == "ext-mixed" &&
                    mixed_messages.at(1).at("tool_call_id") == "ext-mixed",
                "Provider continuation did not receive the mixed Execute tool_result");
        const auto& projected = mixed_messages.at(1).at("content").get_ref<const std::string&>();
        require(projected.starts_with("status: error\n") &&
                    projected.find("source: sessions_v2\n") != std::string::npos &&
                    projected.find("type: validation_error\n") != std::string::npos &&
                    projected.find("external-control-only Execute batch") != std::string::npos &&
                    projected.find('{') == std::string::npos,
                "Mixed Execute provider result must use the standard concise text projection, not JSON");
        require(child_snapshot_events.size() == 3 && child_result_events.size() == 3,
                "A rejected mixed batch must not execute any children");
        std::cout << "extension Execute WITHOUT Load, Host approval and provider identity PASS\n";
        std::cout << "mixed Execute returns paired validation tool_result without child execution PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        if (reader.joinable())
        {
            (void)event_port::port(event_port::Close{registration});
            reader.join();
        }
        return 1;
    }
}
