#pragma once
#include <native/error.shared_leaf.h>
#include <native/runtime_requirements.shared_leaf.h>
#include <tool_dispatcher_event_port_capabilities.contract.h>
#include "handled_tool_call.shared_leaf.h"
#include <account_sandbox>
#include <nlohmann/json.hpp>
#include <cstdint>
#include <filesystem>
#include <memory>
#include <optional>
#include <stop_token>
#include <string>
#include <unordered_set>
namespace tool_dispatcher::native
{
struct RuntimeRequirements;
struct HandledToolCall;
// Native ToolWorker, Computer and Terminal execution belong to this process.
// The parent Session owns only provider admission and result correlation.
class ToolWorker;
class ComputerResident;
class TerminalBroker;
HandledToolCall timeout_tool_result(const nlohmann::json& call, const Error& error);
class ToolCallHandler final
{
  public:
    ToolCallHandler(EventPortCapabilities port, const std::filesystem::path& workspace_path, const RuntimeRequirements& runtime,
                    const nlohmann::json& tool_definitions, std::uint32_t tool_result_timeout_ms,
                    std::stop_token close_token = {}, const std::string& terminal_owner_id = {},
                    const std::string& conversation_id = {}, const std::string& terminal_delta_endpoint = {},
                    const std::string& terminal_delta_address = {}, bool publish_results = true);
    ~ToolCallHandler();
    HandledToolCall execute(const nlohmann::json& raw_tool_call, bool trusted_unsandboxed = false);
    // Optional diagnostic publication; the JSONL broker uses publish_results=false.
    HandledToolCall publish(HandledToolCall&& handled);
    HandledToolCall group_result(const nlohmann::json& call, const nlohmann::json& status,
                                 const std::optional<Error>& error, const nlohmann::json& origin = nullptr);
    // Produce a correlated ordinary tool_result without invoking a worker.
    HandledToolCall unfinished(const nlohmann::json& tool_call, const nlohmann::json& origin = nullptr);
    bool has_result(const std::string& call_id) const;
    void finish_worker();
    void cancel_worker() noexcept;

  private:
    const EventPortCapabilities port_;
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
    bool publish_results_ = true;
    std::unique_ptr<TerminalBroker> terminals_;
};
} // namespace tool_dispatcher::native
