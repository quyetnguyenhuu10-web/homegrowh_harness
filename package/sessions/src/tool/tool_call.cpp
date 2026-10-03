#include "tool_call.h"
#include "tool_worker.h"

#include <event_port>
#include <error/event_port.h>

#include <chrono>
#include <limits>
#include <string>
#include <string_view>
#include <utility>

namespace sessions::detail
{
    namespace
    {
        std::string_view call_id_of(const nlohmann::json& tool_call)
        {
            static constexpr std::string_view empty;
            if (!tool_call.is_object())
                return empty;

            const auto id = tool_call.find("id");
            if (id == tool_call.end() || !id->is_string())
                return empty;

            return id->get_ref<const std::string&>();
        }
    }

    ToolCallHandler::ToolCallHandler(
        const std::filesystem::path& workspace_path,
        const std::filesystem::path& tool_runtime_executable,
        const std::filesystem::path& settings_path,
        const nlohmann::json& tool_definitions,
        const sandbox::config& sandbox_config,
        const sandbox::config& runtime_config,
        std::uint32_t tool_result_timeout_ms,
        sandbox::registry_mode workspace_registry_mode,
        sandbox::registry_mode runtime_registry_mode,
        std::stop_token close_token)
        : workspace_path_(workspace_path),
          tool_runtime_executable_(tool_runtime_executable),
          settings_path_(settings_path),
          tool_definitions_(tool_definitions),
          sandbox_config_(sandbox_config),
          runtime_config_(runtime_config),
          tool_result_timeout_ms_(tool_result_timeout_ms),
          workspace_registry_mode_(workspace_registry_mode),
          runtime_registry_mode_(runtime_registry_mode),
          close_token_(close_token)
    {
    }

    HandledToolCall ToolCallHandler::finish(
        HandledToolCall&& handled) const
    {
        const std::string_view call_id =
            call_id_of(handled.tool_call);
        sessions::detail::checked_port(event_port::Emit{
            "sessions",
            event_port::Level::info,
            "tool_call",
            {},
            nlohmann::json{
                {"call_id", call_id},
                {"tool_call", handled.tool_call}
            }
        });
        sessions::detail::checked_port(event_port::Emit{
            "sessions",
            event_port::Level::info,
            "tool_result",
            {},
            nlohmann::json{
                {"call_id", call_id},
                {"result", handled.result_message}
            }
        });
        return std::move(handled);
    }

    ToolCallHandler::~ToolCallHandler() = default;

    sandbox::process_request ToolCallHandler::worker_request()
    {
        sandbox::process_request process;
        process.executable = tool_runtime_executable_;
        process.working_directory = workspace_path_;
        const auto settings = settings_path_.u8string();
        process.stdin_data = nlohmann::json{{"mode", "stream"}, {"version", 1},
            {"settings_path", std::string(settings.begin(), settings.end())},
            {"tool_definitions", tool_definitions_}}.dump() + "\n";
        process.timeout = std::chrono::milliseconds((std::numeric_limits<std::uint32_t>::max)());
        process.workspace_registry_mode = std::exchange(
            workspace_registry_mode_, sandbox::registry_mode::reconcile);
        process.config = sandbox_config_;
        process.runtime_registry_mode = std::exchange(
            runtime_registry_mode_, sandbox::registry_mode::reconcile);
        process.runtime_config = runtime_config_;
        return process;
    }
    HandledToolCall ToolCallHandler::execute(const nlohmann::json& raw_tool_call)
    {
        if (!worker_) worker_ = std::make_unique<ToolWorker>(worker_request(), close_token_);
        auto packet = worker_->execute(raw_tool_call, tool_result_timeout_ms_);
        return finish({std::move(packet.at("tool_call")), std::move(packet.at("result"))});
    }
    void ToolCallHandler::finish_worker()
    {
        if (worker_) worker_->finish(tool_result_timeout_ms_);
        worker_.reset();
    }
    void ToolCallHandler::cancel_worker() noexcept { worker_.reset(); }
}

