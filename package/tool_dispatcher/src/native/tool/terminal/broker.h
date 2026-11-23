#pragma once
#include <native/runtime_requirements.shared_leaf.h>
#include <tool_dispatcher_event_port_capabilities.contract.h>
#include <message_hub/message_hub.h>
#include <chrono>
#include <functional>
#include <memory>
#include <optional>
#include <span>
#include <string>

namespace tool_dispatcher::native
{
using TerminalHubConnector = message_hub::Result<std::unique_ptr<message_hub::Client>> (*)(const std::string&);
using TerminalModelFormatter = void (*)(std::string_view, nlohmann::json&);
using TerminalReplyDecoder = std::function<std::optional<nlohmann::json>(std::span<const std::uint8_t>)>;
using TerminalReplyDecoderFactory = std::function<TerminalReplyDecoder(std::string)>;
using TerminalLocalExecutor = std::function<nlohmann::json(
    const nlohmann::json&, std::stop_token, account_sandbox::network_access, bool,
    const std::vector<std::filesystem::path>&, bool)>;
// Waiting policy belongs to the Session's terminal broker. Pipe mode waits
// for native completion; PTY yields according to the requested interval.
std::uint32_t terminal_completion_wait_ms(bool pty, const nlohmann::json& plan);

// Session only owns a client. The native terminal runtime and its sandbox
// workers are owned by a separate resident process for each conversation.
class TerminalBroker final
{
    const EventPortCapabilities port_;
    const std::filesystem::path workspace_;
    // Borrow the live Session policy. grant_sandbox_write updates its
    // write_paths; a TerminalRun snapshots those grants only at spawn.
    const RuntimeRequirements& runtime_;
    const std::uint32_t timeout_ms_;
    const std::string owner_id_;
    const std::string conversation_id_;
    const std::string delta_endpoint_;
    const std::string delta_address_;
    const TerminalHubConnector hub_connect_;
    const TerminalModelFormatter format_model_result_;
    const TerminalReplyDecoderFactory reply_decoder_factory_;
    const TerminalLocalExecutor execute_local_;
    nlohmann::json execute_remote(const nlohmann::json&, account_sandbox::network_access,
                                  bool trusted_unsandboxed = false);
    bool await_remote_completion(const std::string&, std::chrono::steady_clock::time_point, std::stop_token);

  public:
    TerminalBroker(EventPortCapabilities port, const std::filesystem::path&, const RuntimeRequirements&, std::uint32_t,
                   std::string owner_id, std::string conversation_id, std::string delta_endpoint,
                   std::string delta_address, TerminalHubConnector hub_connect,
                   TerminalModelFormatter format_model_result,
                   TerminalReplyDecoderFactory reply_decoder_factory,
                   TerminalLocalExecutor execute_local);
    // Source compatibility for older native test composition, never sent to
    // the resident runtime. Local test fixture owns its own registry path.
    TerminalBroker(EventPortCapabilities port, const std::filesystem::path&, const RuntimeRequirements&, std::uint32_t,
                   std::string owner_id, const std::filesystem::path& ignored_fixture_path,
                   std::string conversation_id, std::string delta_endpoint,
                   std::string delta_address, TerminalHubConnector hub_connect,
                   TerminalModelFormatter format_model_result,
                   TerminalReplyDecoderFactory reply_decoder_factory,
                   TerminalLocalExecutor execute_local);
    void finish(nlohmann::json& packet, std::stop_token request_stop, account_sandbox::network_access network,
                bool trusted_unsandboxed = false);
};
} // namespace tool_dispatcher::native
