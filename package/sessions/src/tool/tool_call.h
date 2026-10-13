#pragma once

#include <sandbox>
#include <session>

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
    // Internal representation of an elapsed tool execution deadline.
    HandledToolCall timeout_tool_result(const nlohmann::json& tool_call, const Error& error);

    // Finalize Terminal.run with the permissions bound to this Session;
    // the tool runtime emits a validated launch plan, never grants access.
    void finish_terminal_launch(
        nlohmann::json& packet,
        const sandbox::config& workspace_config,
        const sandbox::config& runtime_config,
        const std::filesystem::path& tool_runtime_executable,
        sandbox::network_access network,
        std::stop_token close_token = {},
        const std::filesystem::path& runtime_settings_path = {});

    class ToolCallHandler final
    {
    public:
        ToolCallHandler(
            const std::filesystem::path& workspace_path,
            const std::filesystem::path& tool_runtime_executable,
            const std::filesystem::path& settings_path,
            const nlohmann::json& tool_definitions,
            const sandbox::config& workspace_config,
            const sandbox::config& runtime_config,
            sandbox::network_access network_access,
            std::uint32_t tool_result_timeout_ms,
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
        const sandbox::config& workspace_config_;
        const sandbox::config& runtime_config_;
        sandbox::network_access network_access_ = sandbox::network_access::none;
        std::uint32_t tool_result_timeout_ms_ = 0;
        std::stop_token close_token_;
        std::unique_ptr<ToolWorker> worker_;
    };
}
