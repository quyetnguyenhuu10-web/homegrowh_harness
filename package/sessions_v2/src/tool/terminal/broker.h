#pragma once
#include "registry.h"
#include <chrono>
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
        const std::filesystem::path conversation_db_path_;
        const std::string conversation_id_;
        const std::string delta_endpoint_;
        const std::string delta_address_;
        std::shared_ptr<TerminalRegistry> unscoped_;
        nlohmann::json execute_remote(const nlohmann::json&, account_sandbox::network_access);
        bool await_remote_completion(const std::string&, std::uint64_t,
            std::chrono::steady_clock::time_point, std::stop_token);
    public:
        TerminalBroker(const std::filesystem::path&, const RuntimeRequirements&,
            std::uint32_t, std::string owner_id, const std::filesystem::path& conversation_db_path,
            std::string conversation_id = {}, std::string delta_endpoint = {},
            std::string delta_address = {});
        nlohmann::json snapshot();
        void finish(nlohmann::json& packet, std::stop_token request_stop,
            account_sandbox::network_access network);
    };
}
