#pragma once

#include "command.h"

#include <cstdint>
#include <exception>
#include <optional>
#include <mutex>
#include <stop_token>
#include <string_view>

#include <session_v2>
#include <event_port_capabilities.contract.h>

namespace sessions_v2_runtime
{
class Runtime final
{
  public:
    explicit Runtime(sessions_v2::detail::EventPortCapabilities port) : port_(port) {}

    Runtime(const Runtime&) = delete;
    Runtime& operator=(const Runtime&) = delete;

    void emit_ready() const;
    void emit_protocol_error(std::exception_ptr error) const noexcept;
    void emit_runtime_failure(std::string_view source, std::exception_ptr error,
                              int exit_code) const noexcept;

    [[nodiscard]] bool execute(Command&& command);
    void request_close() noexcept;
    void request_cancel() noexcept;
    void request_cancel(const Command& command);
    // The Message Hub reader invokes this outside the executor queue so
    // a long-running approve_tool cannot block message acceptance.
    void accept_intervention(const Command& command);
    void accept_pause_control(const Command& command);

  private:
    nlohmann::json register_session(nlohmann::json&& payload);
    nlohmann::json declare_request();
    nlohmann::json start_request();
    nlohmann::json retry_request(const nlohmann::json& payload);
    nlohmann::json request_status();
    nlohmann::json approve_tool(const nlohmann::json& payload);
    nlohmann::json approve_tools(const nlohmann::json& payload);
    nlohmann::json external_tool_result(const nlohmann::json& payload);
    nlohmann::json grant_sandbox_write(const nlohmann::json& payload);
    nlohmann::json grant_terminal_unsandboxed(const nlohmann::json& payload);
    nlohmann::json complete_request(const nlohmann::json& payload);
    nlohmann::json close();
    nlohmann::json cancel();

    void require_session() const;
    void require_no_pending_stage() const;
    std::string state_name() const;

    void emit_finished(const Command& command, nlohmann::json&& result,
                       const char* state_override = nullptr) const;
    void emit_failed(const Command& command, std::exception_ptr error) const noexcept;
    void emit_cancel_event(const Command& command, const char* type,
                           std::exception_ptr error = nullptr) const;

    const sessions_v2::detail::EventPortCapabilities port_;
    std::optional<sessions_v2::Session> session_;
    std::optional<sessions_v2::RequestStage> request_stage_;
    std::uint64_t last_command_id_ = 0;
    std::stop_source close_source_;
    std::mutex session_lifetime_mutex_;
};
} // namespace sessions_v2_runtime
