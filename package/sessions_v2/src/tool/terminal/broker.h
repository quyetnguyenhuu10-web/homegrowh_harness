#pragma once
#include "registry.h"
#include <memory>
#include <string>

namespace sessions_v2::detail
{
    // Session only owns a client. The native terminal runtime and its sandbox
    // workers are owned by a separate resident process for each conversation.
    class TerminalBroker final
    {
        const std::filesystem::path workspace_;
        const RuntimeRequirements runtime_;
        const std::uint32_t timeout_ms_;
        const std::string owner_id_;
        std::shared_ptr<TerminalRegistry> unscoped_;
        nlohmann::json execute_remote(const nlohmann::json&, account_sandbox::network_access);
    public:
        TerminalBroker(const std::filesystem::path&, const RuntimeRequirements&,
            std::uint32_t, std::string owner_id);
        void finish(nlohmann::json& packet, std::stop_token request_stop,
            account_sandbox::network_access network);
    };
}
