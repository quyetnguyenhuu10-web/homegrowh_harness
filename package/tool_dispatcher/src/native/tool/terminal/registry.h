#pragma once
#include <native/runtime_requirements.shared_leaf.h>
#include <tool_dispatcher_event_port_capabilities.contract.h>
#include <nlohmann/json.hpp>
#include <filesystem>
#include <map>
#include <memory>
#include <stop_token>
#include <functional>
#include <vector>
namespace tool_dispatcher::native
{
class TerminalProcess;
class TerminalRegistry final
{
    const EventPortCapabilities port_;
    struct TerminalOwner
    {
        std::filesystem::path executable, working_directory;
        std::vector<std::string> arguments;
        std::string shell;
        bool pty = true;
        account_sandbox::terminal_size size;
        account_sandbox::network_access network = account_sandbox::network_access::none;
        bool host_loopback = false;
        bool unrestricted = false;
        // A terminal is one native process, not a collection of commands.
        std::unique_ptr<TerminalProcess> process;
        nlohmann::json command_state;
        bool killed = false, closed = false;
    };
    // SESSION_V2_TERMINAL_NOTE(2026-10-12): Ownership can now outlive
    // SessionData. Both policy and workspace MUST be stored by value, not
    // borrowed from a closing Session. PSEC/ACL leases remain owned by
    // each running TerminalProcess while this registry remains alive.
    const std::filesystem::path workspace_;
    // Resolved from trusted chat-workspace.toml by the native process,
    // never taken from a model or from dispatcher/terminal IPC.
    const std::filesystem::path owner_log_directory_;
    const RuntimeRequirements runtime_;
    const std::uint32_t timeout_ms_;
    std::stop_source owner_close_;
    std::map<std::string, TerminalOwner> terminals_;
    std::function<void(const std::string&, std::string_view, bool)> live_output_;
    nlohmann::json run(const nlohmann::json& plan, account_sandbox::network_access network,
                       bool host_loopback, std::stop_token request_stop,
                       const std::vector<std::filesystem::path>& write_grants, bool trusted_unsandboxed);
    nlohmann::json snapshot();
    nlohmann::json list() const;
    nlohmann::json manager(const std::string& terminal_id) const;
    nlohmann::json manager(const nlohmann::json& selection) const;
    nlohmann::json spawn_command(const std::string& terminal_id, TerminalOwner& owner,
                                 const std::string& command,
                                 const std::vector<std::filesystem::path>& write_grants);
    nlohmann::json terminal_status(const std::string& terminal_id, const TerminalOwner& owner) const;

  public:
    TerminalRegistry(EventPortCapabilities port, const std::filesystem::path&, const RuntimeRequirements&, std::uint32_t,
                     std::function<void(const std::string&, std::string_view, bool)> live_output = {},
                     const std::filesystem::path& owner_log_directory = {});
    ~TerminalRegistry();
    // Timeout is a per-request execution limit, never a sandbox policy.
    // Report only mismatched security/identity fields to the HHError caller.
    std::vector<std::string> policy_mismatches(const std::filesystem::path&,
                                               const RuntimeRequirements&) const;
    bool owns_log_directory(const std::filesystem::path& value) const;
    // Owner shutdown: stop all PTYs and remove their logs before the
    // parent Host Job Object is allowed to close.
    // Thread-safe cancellation signal only; registry mutation/cleanup stays
    // on the resident's serialized executor. Also wakes a blocked startup.
    void request_shutdown() noexcept { owner_close_.request_stop(); }
    void shutdown();
    nlohmann::json execute(const nlohmann::json& plan, std::stop_token request_stop = {},
                           account_sandbox::network_access network = account_sandbox::network_access::none,
                           bool host_loopback = false,
                           const std::vector<std::filesystem::path>& write_grants = {},
                           bool trusted_unsandboxed = false);
    void finish(nlohmann::json& packet, std::stop_token request_stop = {},
                account_sandbox::network_access network = account_sandbox::network_access::none);
};
// Only the host-selected conversation owner may reuse a registry; a
// mismatched workspace/filesystem policy fails closed. Network is a
// per-Session snapshot passed to each new terminal instead of a registry
// property; existing terminals retain their original PSEC policy. A process-wide
// owning store, not an immortal detached process, controls its lifetime.
std::shared_ptr<TerminalRegistry>
acquire_terminal_registry(EventPortCapabilities port, const std::string& owner_id, const std::filesystem::path&,
                          const RuntimeRequirements&, std::uint32_t,
                          const std::filesystem::path& owner_log_directory = {});
// Resolve storage from runtimev2.toml's sibling configs/chat-workspace.toml.
// Requires an existing, real [storage].workspace_db_directory/<owner_id>.
// Throws a six-field ErrorException if policy, identity or directory is invalid.
std::filesystem::path resolve_terminal_owner_log_directory(
    const std::filesystem::path& runtime_path, const std::string& owner_id);
} // namespace tool_dispatcher::native
