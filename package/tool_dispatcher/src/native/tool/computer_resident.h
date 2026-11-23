#pragma once

#include <native/error.shared_leaf.h>
#include <message_hub/message_hub.h>
#include <nlohmann/json.hpp>
#include <Windows.h>

#include <cstdint>
#include <filesystem>
#include <stop_token>
#include <string>

namespace tool_dispatcher::native
{
    using ComputerHubConnector = message_hub::Result<std::unique_ptr<message_hub::Client>> (*)(const std::string&);
    // Session owns the native Computer Use PROCESS. Tool calls are independent
    // short-lived IPC connections; no ToolWorker or connection owns this PID.
    class ComputerResident final
    {
    public:
        ComputerResident(const std::filesystem::path& executable,
            const std::filesystem::path& workspace, ComputerHubConnector hub_connect);
        ~ComputerResident();
        ComputerResident(const ComputerResident&) = delete;
        ComputerResident& operator=(const ComputerResident&) = delete;

        nlohmann::json execute(const nlohmann::json& call,
            std::uint32_t timeout_ms, std::stop_token cancelled);
        [[nodiscard]] std::uint32_t pid() const noexcept { return pid_; }
        [[nodiscard]] bool running() const noexcept
        {
            return process_ && WaitForSingleObject(process_, 0) == WAIT_TIMEOUT;
        }

    private:
        HANDLE process_ = nullptr;
        HANDLE job_ = nullptr;
        std::uint32_t pid_ = 0;
        std::string endpoint_;
        const ComputerHubConnector hub_connect_;
        std::uint64_t next_command_ = 0;
    };
}
