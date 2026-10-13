#pragma once
#include "process.h"
#include <map>
#include <memory>
#include <stop_token>
#include <functional>
namespace sessions_v2::detail
{
    class TerminalRegistry final
    {
        // SESSION_V2_TERMINAL_NOTE(2026-10-12): Ownership can now outlive
        // SessionData. Both policy and workspace MUST be stored by value, not
        // borrowed from a closing Session. PSEC/ACL leases remain owned by
        // each running TerminalProcess while this registry remains alive.
        const std::filesystem::path workspace_;
        const RuntimeRequirements runtime_;
        const std::uint32_t timeout_ms_;
        std::stop_source owner_close_;
        std::map<std::string, std::unique_ptr<TerminalProcess>> terminals_;
        std::function<void(const std::string&, std::string_view)> live_output_;
        nlohmann::json run(const nlohmann::json& plan, account_sandbox::network_access network);
        nlohmann::json list() const;
    public:
        TerminalRegistry(const std::filesystem::path&, const RuntimeRequirements&, std::uint32_t,
            std::function<void(const std::string&, std::string_view)> live_output = {});
        ~TerminalRegistry();
        bool matches(const std::filesystem::path&, const RuntimeRequirements&, std::uint32_t) const;
        nlohmann::json execute(const nlohmann::json& plan, std::stop_token request_stop = {},
            account_sandbox::network_access network = account_sandbox::network_access::none);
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
        const RuntimeRequirements&, std::uint32_t);
}
