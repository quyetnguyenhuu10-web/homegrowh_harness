#include "event_port_fixture.h"
#include <model_protocol>
#include <tool/tool_call.h>
#include <context/tool_result_projection.h>
#include <util/build_protocol_request.h>
#include <event_port>
#include <error/error.shared_leaf.h>
#include <fstream>
#include <iostream>
#include <stdexcept>
#include <thread>
#include <vector>

namespace
{
    using json = nlohmann::json;
    void require(bool condition, const char* why)
    {
        if (!condition) throw std::runtime_error(why);
    }
}

int main()
{
    try
    {
        auto registration = sessions_v2::detail::checked_port(test_event_port(),
            event_port::Register{"sessions_v2", {}});
        std::vector<event_port::EventPtr> events;
        std::exception_ptr reader_error;
        std::jthread reader([&] {
            try
            {
                for (;;)
                {
                    auto next = event_port::port(event_port::Read{registration});
                    if (next.error)
                    {
                        if (next.error->type == "registration_closed") return;
                        throw std::runtime_error(next.error->message);
                    }
                    events.push_back(std::move(*next.value));
                }
            }
            catch (...) { reader_error = std::current_exception(); }
        });
        // If an assertion below throws before the normal close, release the
        // blocking EventPort reader before jthread joins. Preserve the original
        // assertion and report its real error instead of hanging indefinitely.
        struct ReaderCleanup final
        {
            event_port::Registration& registration;
            std::jthread& reader;
            ~ReaderCleanup() noexcept
            {
                if (!reader.joinable()) return;
                (void)event_port::port(event_port::Close{registration});
                reader.join();
            }
        } reader_cleanup{registration, reader};
        const json call = {{"id", "call_cancelled"}, {"type", "function"},
            {"function", {{"name", "read"}, {"arguments", "{}"}}}};
        sessions_v2::detail::RuntimeRequirements runtime;
        const auto workspace = std::filesystem::current_path();
        sessions_v2::detail::ToolCallHandler handler(test_event_port(), workspace, runtime, json::array(), 1000);
        require(!handler.has_result("call_cancelled"), "Tool already completed");
        auto missing = handler.unfinished(call);
        require(handler.has_result("call_cancelled"), "Missing result was not recorded");
        require(missing.tool_call == call, "Call ID changed");
        const auto& message = missing.result_message;
        require(message.at("role") == "tool" && message.at("tool_call_id") == "call_cancelled",
            "Result must keep tool call correlation");
        const auto payload = json::parse(message.at("content").get<std::string>());
        require(payload.at("version") == 1 && payload.at("call_id") == "call_cancelled"
            && payload.at("results").size() == 1
            && !payload.at("results").at(0).at("ok").get<bool>()
            && payload.at("results").at(0).at("value").is_null()
            && payload.at("results").at(0).at("error").at("message") == "Chưa có kết quả"
            && payload.at("results").at(0).at("error").at("type") == "cancelled",
            "Missing result must preserve ordinary Tool Runtime error semantics");
        bool duplicate_rejected = false;
        try { (void)handler.unfinished(call); }
        catch (const sessions_v2::ErrorException& error)
        {
            duplicate_rejected = error.error().type == "state_error";
        }
        require(duplicate_rejected, "Duplicate tool result was generated");
        std::ifstream result_rules_file(HH_TOOL_RESULT_RULES);
        require(static_cast<bool>(result_rules_file), "Cannot open tool result rules");
        auto for_model = message;
        sessions_v2::detail::project_tool_result_for_model(
            for_model, json::parse(result_rules_file), &model_protocol::tool_results::project);
        require(json::parse(for_model.at("content").get<std::string>()) == payload,
            "Tool result projection must preserve cancelled status");

        std::ifstream history_rules_file(
            std::filesystem::path(HH_TOOL_RULES_DIR).parent_path() / "history" / "openai.json");
        require(static_cast<bool>(history_rules_file), "Cannot open history rules");
        const auto protocol = json{
            {"history_rules", json::parse(history_rules_file)},
            {"request", {{"endpoint", "responses"}, {"input", "input"},
                {"context", "instructions"}, {"tools", "responses"}}}
        };
        const auto history = json::array({
            {{"role", "assistant"}, {"tool_calls", json::array({call})}},
            for_model
        });
        const auto request = sessions_v2::detail::build_protocol_request(
            protocol, &model_protocol::history::convert, "fixture", history, json::array(), "", json::object());
        const auto& input = request.at("input");
        require(input.size() == 2 && input.at(0).at("type") == "function_call"
            && input.at(0).at("call_id") == "call_cancelled"
            && input.at(1).at("type") == "function_call_output"
            && input.at(1).at("call_id") == "call_cancelled"
            && input.at(1).at("output") == message.at("content"),
            "Responses DSL must pair cancelled function call and result");
        const json mcp_call = {{"id", "mcp_cancelled"}, {"type", "function"},
            {"function", {{"name", "mcp_alias_echo"}, {"arguments", "{}"}}}};
        const json mcp_origin = {{"kind", "mcp"}, {"server_id", "fixture"},
            {"generation", "g1"}, {"tool_name", "echo"}};
        const auto mcp_missing = handler.unfinished(mcp_call, mcp_origin);
        require(mcp_missing.result_message.at("tool_call_id") == "mcp_cancelled"
            && !mcp_missing.result_message.contains("origin"),
            "MCP cancellation must preserve canonical tool output without metadata");
        sessions_v2::detail::checked_port(test_event_port(), event_port::Close{registration});
        reader.join();
        if (reader_error) std::rethrow_exception(reader_error);
        require(events.size() == 4 && events.at(0)->type == "tool_call"
            && events.at(0)->data.at("tool_call") == call
            && events.at(1)->type == "tool_result"
            && events.at(1)->data.at("result") == message
            && !events.at(0)->data.contains("origin") && !events.at(1)->data.contains("origin")
            && events.at(2)->type == "tool_call" && events.at(2)->data.at("origin") == mcp_origin
            && events.at(3)->type == "tool_result" && events.at(3)->data.at("origin") == mcp_origin
            && events.at(3)->data.at("call_id") == "mcp_cancelled",
            "Missing result must pass through the standard Tool event stream");
        std::cout << "Cancel missing result: event stream and Responses DSL PASS\n";
        return 0;
    }
    catch (const std::exception& error)
    {
        std::cerr << error.what() << '\n';
        return 1;
    }
}
