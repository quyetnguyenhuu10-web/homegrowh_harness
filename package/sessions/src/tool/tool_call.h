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
            const sandbox::config& sandbox_config,
            const sandbox::config& runtime_config,
            std::uint32_t tool_result_timeout_ms,
            sandbox::registry_mode workspace_registry_mode,
            sandbox::registry_mode runtime_registry_mode,
            std::stop_token close_token = {});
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
        const sandbox::config& sandbox_config_;
        const sandbox::config& runtime_config_;
        std::uint32_t tool_result_timeout_ms_ = 0;
        sandbox::registry_mode workspace_registry_mode_ = sandbox::registry_mode::reconcile;
        sandbox::registry_mode runtime_registry_mode_ = sandbox::registry_mode::reconcile;
        std::stop_token close_token_;
        std::unique_ptr<ToolWorker> worker_;
    };
}

