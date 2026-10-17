#pragma once

#include <session_v2>
#include <nlohmann/json.hpp>
#include <Windows.h>

#include <cstdint>
#include <filesystem>
#include <stop_token>
#include <string>

namespace sessions_v2::detail
{
    // Session owns the native Computer Use PROCESS. Tool calls are independent
    // short-lived IPC connections; no ToolWorker or connection owns this PID.
    class ComputerResident final
    {
    public:
        ComputerResident(const std::filesystem::path& executable,
            const std::filesystem::path& workspace);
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
        std::uint64_t next_command_ = 0;
    };
}
