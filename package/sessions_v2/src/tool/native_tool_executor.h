#pragma once

#include <account_sandbox>
#include <event_port_capabilities.contract.h>
#include <session_v2>

#include <cstdint>
#include <filesystem>
#include <memory>
#include <optional>
#include <stop_token>
#include <string>

namespace sessions_v2::detail
{
struct HandledToolCall;
struct RuntimeRequirements;
class ComputerResident;
class TerminalBroker;
class ToolWorker;

// Owns only native execution and resident handles. The caller owns approval,
// provider history, and publication of the correlated call/result events.
class NativeToolExecutor final
{
  public:
    NativeToolExecutor(EventPortCapabilities port, const std::filesystem::path& workspace_path,
                       const RuntimeRequirements& runtime, const nlohmann::json& tool_definitions,
                       std::uint32_t tool_result_timeout_ms, std::stop_token close_token,
                       const std::string& terminal_owner_id, const std::filesystem::path& conversation_db_path,
                       const std::string& conversation_id, const std::string& terminal_delta_endpoint,
                       const std::string& terminal_delta_address);
    ~NativeToolExecutor();

    HandledToolCall execute(const nlohmann::json& call, bool trusted_unsandboxed);
    void finish_worker();
    void cancel_worker() noexcept;

  private:
    static bool computer_use_tool(const nlohmann::json& call);
    account_sandbox::native_request worker_request();
    const EventPortCapabilities port_;
    const std::filesystem::path& workspace_path_;
    const RuntimeRequirements& runtime_;
    const nlohmann::json& tool_definitions_;
    std::uint32_t tool_result_timeout_ms_;
    std::stop_token close_token_;
    std::unique_ptr<ToolWorker> worker_;
    std::optional<Error> worker_failure_;
    std::unique_ptr<ComputerResident> computer_process_;
    std::unique_ptr<TerminalBroker> terminals_;
};
} // namespace sessions_v2::detail
