#include "tool_call.h"
#include "tool_worker.h"
#include "process_request.h"
#include "terminal/broker.h"
#include <event_port>
#include <error/event_port.h>
#include <error/error.h>
#include <limits>
#include <Windows.h>
namespace sessions_v2::detail
{
    HandledToolCall timeout_tool_result(const nlohmann::json& call, const Error& error)
    {
        const auto& id = call.at("id").get_ref<const std::string&>();
        nlohmann::json payload{{"version", 1}, {"tool", nullptr}, {"call_id", id},
            {"results", nlohmann::json::array({{{"ok", false}, {"value", nullptr}, {"error", error}}})}};
        return {nlohmann::json(call), {{"role", "tool"}, {"tool_call_id", id}, {"content", payload.dump()}}};
    }
    ToolCallHandler::ToolCallHandler(const std::filesystem::path& workspace_path,
        const RuntimeRequirements& runtime, const nlohmann::json& tool_definitions,
        std::uint32_t tool_result_timeout_ms, std::stop_token close_token,
        const std::string& terminal_owner_id)
        : workspace_path_(workspace_path), runtime_(runtime), tool_definitions_(tool_definitions),
          tool_result_timeout_ms_(tool_result_timeout_ms), close_token_(close_token),
          terminals_(std::make_unique<TerminalBroker>(workspace_path, runtime,
              tool_result_timeout_ms, terminal_owner_id)) {}
    ToolCallHandler::~ToolCallHandler() = default;
    HandledToolCall ToolCallHandler::finish(HandledToolCall&& handled) const
    {
        const auto id = handled.tool_call.value("id", std::string());
        checked_port(event_port::Emit{"sessions_v2", event_port::Level::info, "tool_call", {},
            {{"call_id", id}, {"tool_call", handled.tool_call}}});
        checked_port(event_port::Emit{"sessions_v2", event_port::Level::info, "tool_result", {},
            {{"call_id", id}, {"result", handled.result_message}}});
        return std::move(handled);
    }
    account_sandbox::native_request ToolCallHandler::worker_request()
    {
        const auto path = runtime_.runtime_path.u8string();
        auto input = nlohmann::json{{"mode", "stream"}, {"version", 1},
            {"settings_path", std::string(path.begin(), path.end())},
            {"tool_definitions", tool_definitions_}}.dump() + "\n";
        return process_request(workspace_path_, runtime_, runtime_.tool_runtime_executable, workspace_path_, {}, std::move(input));
    }
    HandledToolCall ToolCallHandler::execute(const nlohmann::json& call)
    {
        if (worker_failure_) return finish(timeout_tool_result(call, Error{"sessions_v2", "approve_tool", "worker_unavailable",
            "Tool runtime cannot accept another command after its timeout", {}, {Error(*worker_failure_)}}));
        if (!worker_) worker_ = std::make_unique<ToolWorker>(worker_request(), close_token_);
        try
        {
            auto packet = worker_->execute(call, tool_result_timeout_ms_);
            // SESSION_V2_TERMINAL_NOTE(2026-10-12):
            // tool_runtime's native Terminal interception returns a validated
            // terminal_run/terminal_command PLAN as an ok result. The public
            // TypeScript @hh/tools Terminal executor intentionally returns
            // missing_session when called standalone; Session must finalize
            // the native plan here so Terminal never escapes its sandbox owner.
            terminals_->finish(packet, close_token_, runtime_.network);
            return finish({std::move(packet.at("tool_call")), std::move(packet.at("result"))});
        }
        catch (const ErrorException& exception)
        {
            const auto& error = exception.error();
            if (error.source != "sessions_v2" || error.operation != "approve_tool" || error.type != "timeout") throw;
            worker_failure_ = error;
            return finish(timeout_tool_result(call, error));
        }
    }
    void ToolCallHandler::finish_worker()
    {
        if (worker_ && !worker_failure_) worker_->finish();
        worker_.reset();
        worker_failure_.reset();
    }
    void ToolCallHandler::cancel_worker() noexcept { worker_.reset(); }
}
