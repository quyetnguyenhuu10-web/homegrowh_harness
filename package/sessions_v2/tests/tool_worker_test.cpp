#include "event_port_fixture.h"
#include <model_protocol>
#include <tool/tool_worker.h>
#include <tool/tool_worker.packet.h>
#include <tool/tool_call.h>
#include <util/build_protocol_request.h>
#include <error/error.shared_leaf.h>
#include <error/error.shared_leaf.h>
#include <event_port>
#include <fstream>
#include <iostream>
#include <thread>
#include <vector>
int main()
{
    try
    {
        // A single JSONL packet may cross transport chunk boundaries. The
        // worker must not deliver it until the complete newline-terminated
        // frame is available, and must verify the approved call identity.
        const nlohmann::json call = {{"id", "call-3"}, {"function", {{"name", "read"}}}};
        const nlohmann::json packet = {
            {"command_id", 3},
            {"tool_call", call},
            {"result", {{"tool_call_id", "call-3"}}}
        };
        std::string partial;
        std::deque<nlohmann::json> frames;
        const std::string wire = packet.dump() + "\n";
        const auto middle = wire.size() / 2;
        sessions_v2::detail::append_tool_worker_packets(partial, frames,
            std::string_view(wire.data(), middle));
        if (!frames.empty() || partial.size() != middle) return 1;
        sessions_v2::detail::append_tool_worker_packets(partial, frames,
            std::string_view(wire.data() + middle, wire.size() - middle));
        if (frames.size() != 1 || !partial.empty() || frames.front() != packet) return 1;
        sessions_v2::detail::validate_tool_worker_packet(frames.front(), 3, call);
        bool mismatched = false;
        try { sessions_v2::detail::validate_tool_worker_packet(frames.front(), 4, call); }
        catch (const sessions_v2::ErrorException& error)
        {
            mismatched = error.error().source == "sessions_v2"
                && error.error().operation == "tool_worker"
                && error.error().type == "protocol_error"
                && error.error().data.at(0).at("command_id") == 4;
        }
        if (!mismatched) return 1;

        account_sandbox::native_request request; // Invalid request must fail before any launch or OS mutation.
        sessions_v2::detail::ToolWorker worker(std::move(request));
        bool root_error_preserved = false;
        try { (void)worker.execute({{"id", "fixture"}}, 5000); }
        catch (const sessions_v2::ErrorException& error)
        {
            const auto& original = error.error();
            const auto json = nlohmann::json(original);
            root_error_preserved = original.source == "account_sandbox"
                && json["data"].is_array() && json["causes"].is_array();
        }
        if (!root_error_preserved) return 1;

        // The first tool worker startup can fail before emitting ANY worker
        // packet. Session must still publish the failure with the provider's
        // original call ID and pair it with a function_call_output.
        auto registration = sessions_v2::detail::checked_port(test_event_port(),
            event_port::Register{"sessions_v2", {}});
        std::vector<event_port::EventPtr> events;
        std::exception_ptr reader_failure;
        std::jthread reader([&] {
            try
            {
                for (;;)
                {
                    auto event = event_port::port(event_port::Read{registration});
                    if (event.error)
                    {
                        if (event.error->type == "registration_closed") return;
                        throw std::runtime_error(event.error->message);
                    }
                    events.push_back(std::move(*event.value));
                }
            }
            catch (...) { reader_failure = std::current_exception(); }
        });
        sessions_v2::detail::RuntimeRequirements runtime;
        runtime.runtime_path = std::filesystem::current_path() / "runtimev2.toml";
        runtime.tool_runtime_executable = std::filesystem::current_path()
            / "__hh_missing_tool_worker_fixture__.exe";
        sessions_v2::detail::ToolCallHandler handler(test_event_port(), std::filesystem::current_path(),
            runtime, nlohmann::json::array(), 5000);
        const nlohmann::json failed_call = { {"id", "first-worker-failure"}, {"type", "function"},
            {"function", {{"name", "read"}, {"arguments", "{}"}}} };
        const nlohmann::json later_call = { {"id", "following-tool-failure"}, {"type", "function"},
            {"function", {{"name", "read"}, {"arguments", "{}"}}} };
        const auto first = handler.execute(failed_call);
        const auto later = handler.execute(later_call);
        const auto first_content = nlohmann::json::parse(first.result_message.at("content").get<std::string>());
        const auto later_content = nlohmann::json::parse(later.result_message.at("content").get<std::string>());
        const auto& original = first_content.at("results").at(0).at("error");
        const auto& propagated = later_content.at("results").at(0).at("error");
        if (!handler.has_result("first-worker-failure") || !handler.has_result("following-tool-failure")
            || first.result_message.at("tool_call_id") != "first-worker-failure"
            || later.result_message.at("tool_call_id") != "following-tool-failure"
            || first_content.at("call_id") != "first-worker-failure"
            || later_content.at("call_id") != "following-tool-failure"
            || first_content.at("results").at(0).at("ok") != false
            || later_content.at("results").at(0).at("ok") != false
            || original.at("source") != "account_sandbox"
            || original.size() != 6 || !original.at("data").is_array()
            || !original.at("causes").is_array()
            || propagated.at("type") != "worker_unavailable"
            || propagated.at("causes").size() != 1
            || propagated.at("causes").at(0) != original) return 2;

        sessions_v2::detail::checked_port(test_event_port(), event_port::Close{registration});
        reader.join();
        if (reader_failure) std::rethrow_exception(reader_failure);
        if (events.size() != 4) return 3;
        for (std::size_t index = 0; index < 2; ++index)
        {
            const auto& call = index == 0 ? failed_call : later_call;
            const auto& event_call = *events.at(index * 2);
            const auto& event_result = *events.at(index * 2 + 1);
            if (event_call.type != "tool_call"
                || event_call.data.at("call_id") != call.at("id")
                || event_result.type != "tool_result"
                || event_result.data.at("call_id") != call.at("id")
                || event_result.data.at("result").at("tool_call_id") != call.at("id")) return 4;
        }

        std::ifstream rules(std::filesystem::path(HH_TOOL_RULES_DIR).parent_path()
            / "history" / "openai.json");
        if (!rules) return 5;
        nlohmann::json paired = nlohmann::json::array({
            {{"role", "assistant"}, {"tool_calls", nlohmann::json::array({failed_call, later_call})}},
            first.result_message, later.result_message});
        const nlohmann::json protocol{{"history_rules", nlohmann::json::parse(rules)},
            {"request", {{"endpoint", "responses"}, {"input", "input"},
                {"context", "instructions"}, {"tools", "responses"}}}};
        const auto model_request = sessions_v2::detail::build_protocol_request(protocol, &model_protocol::history::convert,
            "fixture", paired, nlohmann::json::array(), "", nlohmann::json::object());
        const auto& input = model_request.at("input");
        if (input.size() != 4 || input.at(0).at("type") != "function_call"
            || input.at(0).at("call_id") != "first-worker-failure"
            || input.at(1).at("type") != "function_call"
            || input.at(1).at("call_id") != "following-tool-failure"
            || input.at(2).at("type") != "function_call_output"
            || input.at(2).at("call_id") != "first-worker-failure"
            || input.at(3).at("type") != "function_call_output"
            || input.at(3).at("call_id") != "following-tool-failure") return 6;
        std::cout << "Worker startup failure emits paired tool results and model inputs PASS\n";
        return 0;
    }
    catch (const std::exception& error) { std::cerr << error.what() << '\n'; return 1; }
}
