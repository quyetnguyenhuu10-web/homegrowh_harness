#pragma once

#include "command.h"

#include <cstdint>
#include <exception>
#include <optional>
#include <stop_token>
#include <string_view>
#include <condition_variable>
#include <functional>
#include <mutex>
#include <thread>

#include <session>

namespace sessions_runtime
{
    class Runtime final
    {
    public:
        using WorkspaceRegistrar = std::function<sandbox::registry_result(const sessions::WorkspaceConfig&)>;
        Runtime() = default;
        explicit Runtime(WorkspaceRegistrar&& registrar) : register_workspace_(std::move(registrar)) {}
        ~Runtime();

        Runtime(const Runtime&) = delete;
        Runtime& operator=(const Runtime&) = delete;

        void emit_ready() const;
        void emit_protocol_error(std::exception_ptr error) const noexcept;
        void emit_runtime_failure(
            std::string_view source,
            std::exception_ptr error,
            int exit_code) const noexcept;

        [[nodiscard]] bool execute(Command&& command);
        void request_close() noexcept;

    private:
        nlohmann::json register_session(nlohmann::json&& payload);
        nlohmann::json declare_request();
        nlohmann::json start_request();
        nlohmann::json request_status();
        nlohmann::json approve_tool(const nlohmann::json& payload);
        nlohmann::json complete_request(const nlohmann::json& payload);
        nlohmann::json close();

        struct SessionSlot
        {
            std::optional<sessions::Session> session;
            std::optional<sessions::RequestStage> stage;
            std::exception_ptr failure;
            bool ready = false;
        };

        void register_workspaces(sessions::SessionRuntimeConfig&& config) noexcept;
        void publish_session(std::size_t index, sessions::SessionConfig&& config,
            std::exception_ptr failure = nullptr) noexcept;

        SessionSlot& active_session();
        void require_no_pending_stage() const;
        std::string state_name() const;

        void emit_finished(
            const Command& command,
            nlohmann::json&& result,
            const char* state_override = nullptr) const;
        void emit_failed(
            const Command& command,
            std::exception_ptr error) const noexcept;

        std::vector<std::unique_ptr<SessionSlot>> sessions_;
        mutable std::mutex registration_mutex_;
        std::condition_variable registration_ready_;
        std::optional<std::uint64_t> active_session_id_;
        std::uint64_t last_command_id_ = 0;
        std::stop_source close_source_;
        WorkspaceRegistrar register_workspace_ = [](const sessions::WorkspaceConfig& workspace)
        { return sandbox::registry({workspace.path, workspace.filesystem_access}, workspace.registry_mode); };
        std::jthread registrar_;
    };
}
