#include "tool_call.h"
#include "tool_worker.h"

#include <event_port>
#include <error/event_port.h>
#include <error/error.h>
#include <terminal>
#include <toml++/toml.hpp>

#include <array>
#include <chrono>
#include <fstream>
#include <iomanip>
#include <limits>
#include <random>
#include <sstream>
#include <string>
#include <string_view>
#include <utility>

#if defined(_WIN32)
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#include <bcrypt.h>
#elif defined(__linux__)
#include <sys/random.h>
#include <cerrno>
#include <system_error>
#endif

namespace sessions::detail
{
    namespace
    {
        std::string create_terminal_id()
        {
            // 80 random bits, Crockford Base32; short, unambiguous, and still
            // difficult to guess because the identifier locates a local IPC endpoint.
            std::array<unsigned char, 10> random{};
#if defined(_WIN32)
            const NTSTATUS code = BCryptGenRandom(nullptr, random.data(),
                static_cast<ULONG>(random.size()), BCRYPT_USE_SYSTEM_PREFERRED_RNG);
            if (code < 0)
                throw std::system_error(static_cast<int>(code), std::system_category(), "BCryptGenRandom(terminal id)");
#elif defined(__linux__)
            std::size_t read = 0;
            while (read < random.size())
            {
                const ssize_t bytes = ::getrandom(random.data() + read, random.size() - read, 0);
                if (bytes < 0 && errno == EINTR) continue;
                if (bytes <= 0) throw std::system_error(errno, std::generic_category(), "getrandom(terminal id)");
                read += static_cast<std::size_t>(bytes);
            }
#endif
            static constexpr char digits[] = "0123456789abcdefghjkmnpqrstvwxyz";
            std::string result = "t-";
            for (std::size_t i = 0; i < random.size(); i += 5)
            {
                std::uint64_t block = 0;
                for (std::size_t j = 0; j < 5; ++j)
                    block = (block << 8) | random[i + j];
                for (int shift = 35; shift >= 0; shift -= 5)
                    result.push_back(digits[(block >> shift) & 31]);
            }
            return result;
        }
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

    // Tool runtime validates model arguments and emits a native launch
    // request. Session alone composes sandbox::launch_detached with the
    // bound capabilities it owns. Do not leak the internal plan to model.
    void finish_terminal_launch(
            nlohmann::json& packet,
            const sandbox::config& workspace_config,
            const sandbox::config& runtime_config,
            const std::filesystem::path& tool_runtime_executable,
            sandbox::network_access network,
            std::stop_token close_token,
            const std::filesystem::path& runtime_settings_path)
        {
            const auto& call = packet.at("tool_call");
            const auto& function = call.at("function");
            const auto& tool_name = function.at("name").get_ref<const std::string&>();
            if (tool_name != "Terminal" && tool_name != "TerminalRun"
                && tool_name != "TerminalWrite" && tool_name != "TerminalRead"
                && tool_name != "TerminalStatus" && tool_name != "TerminalResize"
                && tool_name != "TerminalKill") return;

            auto& message = packet.at("result");
            auto payload = nlohmann::json::parse(message.at("content").get<std::string>(), nullptr, false);
            if (payload.is_discarded() || !payload.is_object()
                || !payload.contains("results") || !payload["results"].is_array()
                || payload["results"].size() != 1 || !payload["results"][0].is_object())
            {
                throw ErrorException(Error{"sessions", "finish_terminal_launch", "protocol_error",
                    "Tool runtime returned an invalid Terminal result", {}, {}});
            }
            auto& item = payload["results"][0];
            if (item.value("ok", false) == false) return; // Preserve runtime validation error verbatim.

            const auto& plan = item.at("value");
            if (!plan.is_object() || !plan.contains("operation") || !plan["operation"].is_string())
            {
                throw ErrorException(Error{"sessions", "finish_terminal_launch", "protocol_error",
                    "Tool runtime returned an invalid detached launch plan", {}, {}});
            }
            if (close_token.stop_requested())
            {
                item = {{"ok", false}, {"value", nullptr}, {"error", Error{
                    "sessions", "finish_terminal_launch", "cancelled",
                    "Session closed before terminal could be launched", {}, {}}}};
            }
            else
            {
                try
                {
                    const auto operation = plan.at("operation").get<std::string>();
                    if (operation == "terminal_run")
                    {
                        if (!plan.contains("executable") || !plan["executable"].is_string()
                            || !plan.contains("working_directory") || !plan["working_directory"].is_string()
                            || !plan.contains("arguments") || !plan["arguments"].is_array())
                            throw ErrorException(Error{"sessions", "finish_terminal_launch", "protocol_error",
                                "Tool runtime supplied an invalid Terminal.run plan", {}, {}});

                        const auto endpoint = create_terminal_id();
#if defined(_WIN32)
                        std::filesystem::path history_file;
                        if (!runtime_settings_path.empty())
                        {
                            const auto settings = toml::parse_file(runtime_settings_path.string());
                            const auto configured = settings["runtime"]["terminal_history_file"]["path"].value<std::string>();
                            if (!configured || configured->empty())
                                throw std::runtime_error("runtime.terminal_history_file.path is required");
                            history_file = std::filesystem::u8path(*configured);
                            if (history_file.is_relative()) history_file = runtime_settings_path.parent_path() / history_file;
                        }
                        else
                        {
                            history_file = tool_runtime_executable.parent_path().parent_path() / "terminal_history" / "ConsoleHost_history.txt";
                        }
                        const auto history_directory = history_file.parent_path();
                        std::error_code history_error;
                        std::filesystem::create_directories(history_directory, history_error);
                        if (history_error || std::filesystem::is_symlink(history_directory))
                            throw std::runtime_error("Terminal history directory is unavailable");
                        if (!std::filesystem::exists(history_file))
                        {
                            std::ofstream created(history_file, std::ios::app);
                            if (!created) throw std::runtime_error("Could not create Terminal history file");
                        }
                        auto history_capability = sandbox::apply_access(history_directory,
                            sandbox::filesystem_access::read_write, true,
                            sandbox::registry_mode::reconcile, true);
                        if (history_capability.error)
                            throw ErrorException(convert_error<Error>(std::move(*history_capability.error)));
#endif
                        nlohmann::json bootstrap{
                            {"endpoint", endpoint}, {"executable", plan.at("executable")},
                            {"arguments", plan.at("arguments")},
                            {"working_directory", plan.at("working_directory")},
                            {"columns", plan.at("columns")}, {"rows", plan.at("rows")},
                            {"command", plan.at("command")}
                        };
#if defined(_WIN32)
                        const auto history_u8 = history_file.u8string();
                        bootstrap["history_file"] = std::string(history_u8.begin(), history_u8.end());
                        bootstrap["shell"] = plan.at("shell");
#endif
                        sandbox::detached_process_request request;
#if defined(_WIN32)
                        request.executable = tool_runtime_executable.parent_path() / "terminal_session.exe";
#else
                        request.executable = tool_runtime_executable.parent_path() / "terminal_session";
#endif
                        request.arguments = {bootstrap.dump()};
                        request.working_directory = std::filesystem::u8path(plan.at("working_directory").get<std::string>());
                        request.config = workspace_config;
                        request.runtime_config = runtime_config;
#if defined(_WIN32)
                        auto merged = request.config.merge(std::move(history_capability.value->filesystem));
                        if (merged.error)
                            throw ErrorException(convert_error<Error>(std::move(*merged.error)));
#endif
                        request.network = network;
                        request.allow_pty_devices = true;
                        auto launched = sandbox::launch_detached(request);
                        if (launched.error)
                            item = {{"ok", false}, {"value", nullptr},
                                {"error", convert_error<Error>(std::move(*launched.error))}};
                        else
                            item = {{"ok", true}, {"error", nullptr}, {"value", {
                                {"action", "run"},
                                {"terminalId", ::terminal::make_id(endpoint, launched.value->process_id)},
                                {"pid", launched.value->process_id}, {"status", "starting"},
                                {"interactive", true}, {"cursor", 0}
                            }}};
                    }
                    else if (operation == "terminal_command")
                    {
                        const std::string endpoint = plan.at("terminalId").get<std::string>();
                        nlohmann::json command = plan;
                        command.erase("operation");
                        command.erase("terminalId");
                        const auto response = ::terminal::request(endpoint, command);
                        if (!response.is_object() || !response.contains("ok")
                            || !response.at("ok").is_boolean()
                            || !response.contains("value") || !response.contains("error"))
                            throw ErrorException(Error{"sessions", "finish_terminal_launch", "protocol_error",
                                "Terminal IPC returned an invalid response", {}, {}});
                        item = response;
                    }
                    else
                        throw ErrorException(Error{"sessions", "finish_terminal_launch", "protocol_error",
                            "Unknown Terminal native operation", {{{"operation", operation}}}, {}});
                }
                catch (...)
                {
                    item = {{"ok", false}, {"value", nullptr},
                        {"error", exception_error("terminal_operation", std::current_exception())}};
                }
            }
            message["content"] = payload.dump();
        }

    HandledToolCall timeout_tool_result(const nlohmann::json& raw_tool_call, const Error& error)
    {
        const auto& call_id = raw_tool_call.at("id").get_ref<const std::string&>();
        const nlohmann::json payload{
            {"version", 1},
            {"tool", nullptr},
            {"call_id", call_id},
            {"results", nlohmann::json::array({
                {{"ok", false}, {"value", nullptr}, {"error", error}}
            })}
        };
        return {nlohmann::json(raw_tool_call),
            {{"role", "tool"}, {"tool_call_id", call_id}, {"content", payload.dump()}}};
    }

    ToolCallHandler::ToolCallHandler(
        const std::filesystem::path& workspace_path,
        const std::filesystem::path& tool_runtime_executable,
        const std::filesystem::path& settings_path,
        const nlohmann::json& tool_definitions,
        const sandbox::config& workspace_config,
        const sandbox::config& runtime_config,
        sandbox::network_access network_access,
        std::uint32_t tool_result_timeout_ms,
        std::stop_token close_token)
        : workspace_path_(workspace_path),
          tool_runtime_executable_(tool_runtime_executable),
          settings_path_(settings_path),
          tool_definitions_(tool_definitions),
          workspace_config_(workspace_config),
          runtime_config_(runtime_config),
          network_access_(network_access),
          tool_result_timeout_ms_(tool_result_timeout_ms),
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
        process.config = workspace_config_;
        process.runtime_config = runtime_config_;
        process.network = network_access_;
        return process;
    }
    HandledToolCall ToolCallHandler::execute(const nlohmann::json& raw_tool_call)
    {
        if (!worker_) worker_ = std::make_unique<ToolWorker>(worker_request(), close_token_);
        try
        {
            auto packet = worker_->execute(raw_tool_call, tool_result_timeout_ms_);
            finish_terminal_launch(packet, workspace_config_, runtime_config_,
                tool_runtime_executable_, network_access_, close_token_, settings_path_);
            return finish({std::move(packet.at("tool_call")), std::move(packet.at("result"))});
        }
        catch (const ErrorException& exception)
        {
            const Error& error = exception.error();
            if (error.source != "sessions" || error.operation != "approve_tool"
                || error.type != "timeout")
                throw;

            // The timed-out tool worker has been stopped by ToolWorker::execute.
            // Replace the broker only for the next approved tool. The timeout is
            // a tool result, not a failed Session/turn.
            worker_.reset();
            return finish(timeout_tool_result(raw_tool_call, error));
        }
    }
    void ToolCallHandler::finish_worker()
    {
        if (worker_) worker_->finish();
        worker_.reset();
    }
    void ToolCallHandler::cancel_worker() noexcept { worker_.reset(); }
}
