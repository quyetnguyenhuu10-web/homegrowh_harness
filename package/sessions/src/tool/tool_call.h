#pragma once

#include <sandbox>

#include <cstdint>
#include <filesystem>
#include <memory>
#include <stop_token>

#include <nlohmann/json.hpp>

namespace sessions::detail
{
    class ToolWorker;
    struct HandledToolCall
    {
        nlohmann::json tool_call;
        nlohmann::json result_message;
    };

    class ToolCallHandler final
    {
    public:
        ToolCallHandler(
            const std::filesystem::path& workspace_path,
            const std::filesystem::path& tool_runtime_executable,
            const std::filesystem::path& settings_path,
            const nlohmann::json& tool_definitions,
            const sandbox::config& requested_permissions,
            const sandbox::config& runtime_config,
            std::uint32_t tool_result_timeout_ms,
            std::stop_token close_token = {},
            std::optional<std::uint64_t> session_id = std::nullopt);
        ~ToolCallHandler();

        HandledToolCall execute(const nlohmann::json& raw_tool_call);
        void finish_worker();
        void cancel_worker() noexcept;

    private:
        HandledToolCall finish(HandledToolCall&& handled) const;
        sandbox::process_request worker_request();

        const std::filesystem::path& workspace_path_;
        const std::filesystem::path& tool_runtime_executable_;
        const std::filesystem::path& settings_path_;
        const nlohmann::json& tool_definitions_;
        const sandbox::config& requested_permissions_;
        const sandbox::config& runtime_config_;
        std::uint32_t tool_result_timeout_ms_ = 0;
        std::stop_token close_token_;
        std::optional<std::uint64_t> session_id_;
        std::unique_ptr<ToolWorker> worker_;
    };
}

