#include <session_v2>
#include <request/request.h>
#include <event_port>
#include <error/event_port.h>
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
    std::mutex observations_mutex;
    std::vector<json> observed_currents;

    void require(bool condition, const char* message)
    {
        if (!condition) throw std::runtime_error(message);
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
        try { operation(); }
        catch (const sessions_v2::ErrorException& error)
        {
            valid = error.error().source == "sessions_v2"
                && error.error().operation == "tool_control"
                && error.error().type == "validation_error";
        }
        require(valid, "Wrong external handoff must reject without failing the Session");
    }
}

namespace sessions_v2
{
    CompactionResult compact_history(const std::string&, TransportProvider,
        const std::string&, const std::string&, std::string_view,
        const json&, EventSink, const json&, const json&)
    {
        throw std::runtime_error("Unexpected compaction");
    }

    CompactionResult request(const std::string&, TransportProvider,
        const std::string&, const std::string&, std::string_view, std::string_view,
        const json& current, const json&, bool, const json&,
        EventSink sink, EventSink, CompactionResponse*,
        const std::function<void(const json&)>& on_messages,
        const json&, const json&, const std::filesystem::path&, bool)
    {
        const auto request_index = requests.fetch_add(1);
        {
            std::lock_guard lock(observations_mutex);
            observed_currents.push_back(current);
        }
        if (on_messages) on_messages(json::array({{{"role", "user"}, {"content", "fixture"}}}));
        if (request_index == 0)
        {
            emit(sink, {{"choices", json::array({{{"index", 0}, {"delta", {{"tool_calls", json::array({
                {{"index", 0}, {"id", "ext-deploy"}, {"type", "function"},
                    {"function", {{"name", "ExtensionDeploy"}, {"arguments", R"({"extensionId":"sample","install":true})"}}}},
                {{"index", 1}, {"id", "ext-list"}, {"type", "function"},
                    {"function", {{"name", "ExtensionList"}, {"arguments", "{}"}}}},
                {{"index", 2}, {"id", "ext-open"}, {"type", "function"},
                    {"function", {{"name", "ExtensionOpen"}, {"arguments", R"({"extensionId":"sample"})"}}}}
            })}}}}})}});
        }
        else emit(sink, {{"choices", json::array({{{"index", 0}, {"delta", {{"content", "finished"}}}}})}});
        auto result = sink.on_finished(sink.context);
        require(!result.error, "Provider finish failed");
        return {json::array(), {{"context", 100}}};
    }
}

int main()
{
    using namespace sessions_v2;
    {
        using sessions_v2_runtime::CommandOpcode;
        using sessions_v2_runtime::decode_command;
        const nlohmann::json wire = nlohmann::json::array({1, 17, {
            {"turn_id", 4}, {"tool_index", 0}, {"tool_call_id", "ext-id"},
            {"tool_name", "ExtensionList"},
            {"result", {{"value", {{"extensions", nlohmann::json::array()}}}, {"error", nullptr}}}
        }});
        auto decoded = decode_command(nlohmann::json::to_cbor(wire));
        require(decoded.opcode == CommandOpcode::external_tool_result,
            "Native command opcode 17 did not decode");
        auto invalid_wire = wire;
        invalid_wire.at(2).erase("tool_call_id");
        bool invalid_rejected = false;
        try { (void)decode_command(nlohmann::json::to_cbor(invalid_wire)); }
        catch (const std::invalid_argument&) { invalid_rejected = true; }
        require(invalid_rejected, "Missing handoff correlation ID was accepted by wire decoder");
    }
    auto registration = detail::checked_port(event_port::Register{"sessions_v2", {}});
    std::exception_ptr reader_error;
    std::vector<json> result_events;
    std::jthread reader([&]
    {
        try
        {
            for (;;)
            {
                auto event = event_port::port(event_port::Read{registration});
                if (event.error)
                {
                    if (event.error->type == "registration_closed") break;
                    throw std::runtime_error(event.error->message);
                }
                if ((*event.value)->type == "tool_result") result_events.push_back((*event.value)->data);
            }
        }
        catch (...) { reader_error = std::current_exception(); }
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
        config.history = json::array();
        config.session_current = {{"messages", json::array({{{"role", "user"}, {"content", "fixture"}}})}};
        config.tool_definitions = load(HH_BOOTSTRAP_TOOL_SCHEMA);
        config.request_protocol = {
            {"request", {{"endpoint", "chat_completions"}}},
            {"history_rules", json::object()}, {"usage_rules", json::object()},
            {"tool_result_rules", {{"rules", json::array()}, {"remove_fields", json::array()}}}
        };
        auto session = register_session(std::move(config));
        auto stage = declare_request(session);
        const auto turn = start_request(session, std::move(stage));
        const auto deploy_success = json{{"value", {{"extensionId", "sample"}, {"published", true},
            {"installed", false}, {"entries", json::array()}}}, {"error", nullptr}};
        const auto list_success = json{{"value", json::array({
            {{"id", "sample"}, {"name", "Sample Extension"}, {"version", "1.2.3"},
                {"installed", true}, {"capability", "models.register"}, {"view", "service.models"},
                {"description", "Offline model provider"}},
            {{"id", "other"}, {"name", "Other Extension"}, {"version", "0.9.0"},
                {"installed", false}, {"capability", "workspace"}, {"view", "right.panel"}}
        })}, {"error", nullptr}};
        const json error{{"source", "extension_host"}, {"operation", "open"},
            {"type", "not_installed"}, {"message", "Extension is not installed"},
            {"data", json::array({{{"extensionId", "sample"}}})}, {"causes", json::array()}};
        const auto failure = json{{"value", nullptr}, {"error", error}};
        const char* const ids[] = {"ext-deploy", "ext-list", "ext-open"};
        const char* const names[] = {"ExtensionDeploy", "ExtensionList", "ExtensionOpen"};
        for (std::uint64_t index = 0; index < 3; ++index)
        {
            auto status = wait_request(session);
            require(status.turn_id == turn && status.next_tool.has_value()
                && status.next_tool->at("tool_index") == index,
                "Unexpected next extension tool");
            rejected([&] { approve_tool(session, turn, index); });
            rejected([&] { submit_external_tool_result(session, turn + 1, index, ids[index], names[index], deploy_success); });
            rejected([&] { submit_external_tool_result(session, turn, index + 1, ids[index], names[index], deploy_success); });
            rejected([&] { submit_external_tool_result(session, turn, index, "wrong-id", names[index], deploy_success); });
            rejected([&] { submit_external_tool_result(session, turn, index, ids[index], "read", deploy_success); });
            rejected([&] { submit_external_tool_result(session, turn, index, ids[index], names[index],
                {{"value", json::object()}, {"error", error}}); });
            const auto& result = index == 2 ? failure : index == 1 ? list_success : deploy_success;
            submit_external_tool_result(session, turn, index, ids[index], names[index], result);
            rejected([&] { submit_external_tool_result(session, turn, index, ids[index], names[index], result); });
            approve_tool(session, turn, index);
            rejected([&] { submit_external_tool_result(session, turn, index, ids[index], names[index], result); });
        }
        require(wait_request(session).model_finished, "First provider request did not finish");
        complete_request(session, turn);
        auto next_stage = declare_request(session);
        const auto next_turn = start_request(session, std::move(next_stage));
        require(wait_request(session).model_finished, "Continuation did not finish");
        complete_request(session, next_turn);
        (void)close_session(std::move(session));
        detail::checked_port(event_port::Close{registration});
        reader.join();
        if (reader_error) std::rethrow_exception(reader_error);
        require(requests == 2 && result_events.size() == 3, "External tools must emit exactly three results");
        for (std::size_t index = 0; index < 3; ++index)
        {
            const auto& event = result_events.at(index);
            require(event.at("call_id") == ids[index]
                && event.at("result").at("tool_call_id") == ids[index],
                "External result lost the model's tool_call_id");
            const auto body = json::parse(event.at("result").at("content").get<std::string>());
            if (index == 2)
                require(body.at("status") == "error" && body.at("error") == error,
                    "External error branch lost its six-field original error");
            else if (index == 1)
                require(body == list_success.at("value"), "ExtensionList raw event changed its Host array");
            else require(body == deploy_success.at("value"), "ExtensionDeploy raw event changed Host JSON");
        }
        require(observed_currents.size() == 2, "Provider continuation is missing");
        const auto& messages = observed_currents.at(1).at("messages");
        std::size_t paired = 0;
        for (const auto& message : messages)
            if (message.value("role", "") == "tool")
            {
                require(message.at("tool_call_id") == ids[paired], "History tool result order changed");
                const auto& text = message.at("content").get_ref<const std::string&>();
                if (paired == 0)
                    require(text.find("ExtensionDeploy\n") == 0
                        && text.find("extensionId: sample\n") != std::string::npos
                        && text.find("published: true\n") != std::string::npos
                        && text.find("installed: false\n") != std::string::npos
                        && text.find("entries\"") == std::string::npos,
                        "ExtensionDeploy model result was not projected as useful plain text");
                if (paired == 1)
                    require(text.find("ExtensionList\nextensions: 2\n") == 0
                        && text.find("sample | Sample Extension | version 1.2.3 | installed") != std::string::npos
                        && text.find("other | Other Extension | version 0.9.0 | not installed") != std::string::npos,
                        "ExtensionList model result must summarize native catalogue entries");
                if (paired == 2)
                    require(text.find("ExtensionOpen\nstatus: error\n") == 0
                        && text.find("type: not_installed\n") != std::string::npos
                        && text.find("message: Extension is not installed\n") != std::string::npos
                        && text.find("detail: {\"extensionId\":\"sample\"}") != std::string::npos,
                        "ExtensionOpen model error lost actionable Host failure details");
                ++paired;
            }
        require(paired == 3, "Provider continuation is missing correlated external results");
        std::cout << "extension native handoff PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        detail::checked_port(event_port::Close{registration});
        reader.join();
        std::cerr << error.what() << '\n';
        return 1;
    }
}
