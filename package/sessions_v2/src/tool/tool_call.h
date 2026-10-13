#pragma once
#include <account_sandbox>
#include <session_v2>
#include <session/runtime_requirements.h>
#include <memory>
namespace sessions_v2::detail
{
    class ToolWorker;
    class TerminalBroker;
    struct HandledToolCall { nlohmann::json tool_call; nlohmann::json result_message; };
    HandledToolCall timeout_tool_result(const nlohmann::json& call, const Error& error);
    class ToolCallHandler final
    {
    public:
        ToolCallHandler(const std::filesystem::path& workspace_path,
            const RuntimeRequirements& runtime, const nlohmann::json& tool_definitions,
            std::uint32_t tool_result_timeout_ms, std::stop_token close_token = {},
            const std::string& terminal_owner_id = {});
        ~ToolCallHandler();
        HandledToolCall execute(const nlohmann::json& raw_tool_call);
        void finish_worker();
        void cancel_worker() noexcept;
    private:
        HandledToolCall finish(HandledToolCall&& handled) const;
        account_sandbox::native_request worker_request();
        const std::filesystem::path& workspace_path_;
        const RuntimeRequirements& runtime_;
        const nlohmann::json& tool_definitions_;
        std::uint32_t tool_result_timeout_ms_;
        std::stop_token close_token_;
        std::unique_ptr<ToolWorker> worker_;
        std::optional<Error> worker_failure_;
        std::unique_ptr<TerminalBroker> terminals_;
    };
}
