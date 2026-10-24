#pragma once
#include <account_sandbox>
#include <session_v2>
#include <session/runtime_requirements.h>
#include <memory>
#include <unordered_set>
namespace sessions_v2::detail
{
    class ToolWorker;
    class ComputerResident;
    class TerminalBroker;
    struct HandledToolCall { nlohmann::json tool_call; nlohmann::json result_message; };
    HandledToolCall timeout_tool_result(const nlohmann::json& call, const Error& error);
    class ToolCallHandler final
    {
    public:
        ToolCallHandler(const std::filesystem::path& workspace_path,
            const RuntimeRequirements& runtime, const nlohmann::json& tool_definitions,
            std::uint32_t tool_result_timeout_ms, std::stop_token close_token = {},
            const std::string& terminal_owner_id = {},
            const std::filesystem::path& conversation_db_path = {},
            const std::string& conversation_id = {},
            const std::string& terminal_delta_endpoint = {},
            const std::string& terminal_delta_address = {});
        ~ToolCallHandler();
        HandledToolCall execute(const nlohmann::json& raw_tool_call);
        HandledToolCall group_result(const nlohmann::json& call,
            const nlohmann::json& status, const std::optional<Error>& error,
            const nlohmann::json& origin = nullptr);
        // Produce a correlated ordinary tool_result without invoking a worker.
        // Used only by the Session's explicit cancellation reconciliation.
        HandledToolCall unfinished(const nlohmann::json& tool_call,
            const nlohmann::json& origin = nullptr);
        bool has_result(const std::string& call_id) const;
        nlohmann::json terminal_snapshot();
        void finish_worker();
        void cancel_worker() noexcept;
    private:
        HandledToolCall finish(HandledToolCall&& handled, const nlohmann::json& origin = nullptr);
        account_sandbox::native_request worker_request();
        const std::filesystem::path& workspace_path_;
        const RuntimeRequirements& runtime_;
        const nlohmann::json& tool_definitions_;
        std::uint32_t tool_result_timeout_ms_;
        std::stop_token close_token_;
        std::unique_ptr<ToolWorker> worker_;
        std::optional<Error> worker_failure_;
        std::unique_ptr<ComputerResident> computer_process_;
        std::unordered_set<std::string> emitted_results_;
        std::unique_ptr<TerminalBroker> terminals_;
    };
}
