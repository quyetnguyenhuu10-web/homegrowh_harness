#pragma once
#include "process.h"
#include <map>
#include <memory>
#include <stop_token>
#include <functional>
#include <vector>
namespace sessions_v2::detail
{
    // Pipe mode is completion-driven with a fixed five-minute ceiling. Model
    // yield_time_ms applies only to ConPTY, never to non-interactive pipes.
    inline constexpr std::uint32_t pipe_completion_wait_ms = 300000;
    inline std::uint32_t terminal_completion_wait_ms(
        bool pty, const nlohmann::json& plan)
    {
        return pty ? plan.value("yield_time_ms", 0u) : pipe_completion_wait_ms;
    }

    class TerminalRegistry final
    {
        struct TerminalOwner {
            std::filesystem::path executable, working_directory;
            std::vector<std::string> arguments;
            std::string shell;
            bool pty = true;
            account_sandbox::terminal_size size;
            account_sandbox::network_access network = account_sandbox::network_access::none;
            bool host_loopback = false;
            std::map<std::uint64_t, std::unique_ptr<TerminalProcess>> commands;
            // Compact RAM facts survive worker pruning; no output/log contents.
            std::map<std::uint64_t, nlohmann::json> command_states;
            std::uint64_t latest = 0;
            bool killed = false, closed = false;
        };
        // SESSION_V2_TERMINAL_NOTE(2026-10-12): Ownership can now outlive
        // SessionData. Both policy and workspace MUST be stored by value, not
        // borrowed from a closing Session. PSEC/ACL leases remain owned by
        // each running TerminalProcess while this registry remains alive.
        const std::filesystem::path workspace_;
        const std::filesystem::path conversation_db_path_;
        const RuntimeRequirements runtime_;
        const std::uint32_t timeout_ms_;
        std::stop_source owner_close_;
        std::map<std::string, TerminalOwner> terminals_;
        std::function<void(const std::string&, std::uint64_t, std::string_view, bool)> live_output_;
        nlohmann::json run(const nlohmann::json& plan, account_sandbox::network_access network,
            bool host_loopback, std::stop_token request_stop);
        nlohmann::json snapshot();
        nlohmann::json list() const;
        nlohmann::json manager(const std::string& terminal_id) const;
        nlohmann::json manager(const nlohmann::json& selection) const;
        nlohmann::json spawn_command(const std::string& terminal_id, TerminalOwner& owner,
            const std::string& command);
        nlohmann::json terminal_status(const std::string& terminal_id, const TerminalOwner& owner) const;
    public:
        TerminalRegistry(const std::filesystem::path&, const RuntimeRequirements&, std::uint32_t,
            std::function<void(const std::string&, std::uint64_t, std::string_view, bool)> live_output = {},
            const std::filesystem::path& conversation_db_path = {});
        ~TerminalRegistry();
        // Timeout is a per-request execution limit, never a sandbox policy.
        // Report only mismatched security/identity fields to the HHError caller.
        std::vector<std::string> policy_mismatches(
            const std::filesystem::path&, const RuntimeRequirements&) const;
        bool owns_conversation_path(const std::filesystem::path& value) const
        { return conversation_db_path_ == value; }
        // Owner shutdown: stop all PTYs and remove their logs before the
        // parent Host Job Object is allowed to close.
        void shutdown();
        nlohmann::json execute(const nlohmann::json& plan, std::stop_token request_stop = {},
            account_sandbox::network_access network = account_sandbox::network_access::none,
            bool host_loopback = false);
        void finish(nlohmann::json& packet, std::stop_token request_stop = {},
            account_sandbox::network_access network = account_sandbox::network_access::none);
    };
    // Only the host-selected conversation owner may reuse a registry; a
    // mismatched workspace/filesystem policy fails closed. Network is a
    // per-Session snapshot passed to each new terminal instead of a registry
    // property; existing terminals retain their original PSEC policy. A process-wide
    // owning store, not an immortal detached process, controls its lifetime.
    std::shared_ptr<TerminalRegistry> acquire_terminal_registry(
        const std::string& owner_id, const std::filesystem::path&,
            const RuntimeRequirements&, std::uint32_t,
            const std::filesystem::path& conversation_db_path = {});
}
