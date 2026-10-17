#include <shell>
#include "available_shells.h"
#include "safe_utf8.h"
#include "strip_ansi.h"
#include "output_tail.h"
#if defined(_WIN32)
#include "windows/run_native_process.h"
#elif defined(__linux__)
#include "linux/run_native_process.h"
#endif
#include <algorithm>
#include <cctype>
#include <exception>
#include <filesystem>
#include <string>
#include <string_view>
#include <utility>
#include <vector>
namespace shell {
namespace {
        nlohmann::json make_error(std::string_view operation, std::string_view type,
            std::string_view message, nlohmann::json details = nlohmann::json::object())
        {
            return {{"source", "Shell"}, {"operation", operation}, {"type", type},
                {"message", message}, {"data", nlohmann::json::array({std::move(details)})},
                {"causes", nlohmann::json::array()}};
        }
        std::string path_text(const std::filesystem::path& path)
        {
            const auto bytes = path.u8string();
            return {reinterpret_cast<const char*>(bytes.data()), bytes.size()};
        }
        nlohmann::json current_exception_error(std::string_view operation)
        {
            try { throw; }
            catch (const std::exception& exception)
            {
                return make_error(operation, "exception", exception.what());
            }
            catch (...)
            {
                return make_error(operation, "exception", "Unknown native Shell exception");
            }
        }
        constexpr std::size_t max_output_bytes = 30 * 1024;
        constexpr std::size_t max_output_lines = 2000;
        std::string trim(std::string value)
        {
            const auto space = [](unsigned char c) { return std::isspace(c) != 0; };
            value.erase(value.begin(), std::find_if_not(value.begin(), value.end(), space));
            value.erase(std::find_if_not(value.rbegin(), value.rend(), space).base(), value.end());
            return value;
        }

        nlohmann::json selection_error(const std::string& requested, std::string_view type,
            std::string_view message, const nlohmann::json& candidates = nlohmann::json::array())
        {
#ifdef _WIN32
            constexpr const char* platform = "win32";
#else
            constexpr const char* platform = "linux";
#endif
            return make_error("select_shell", type, message,
                {{"requested_shell", requested}, {"platform", platform}, {"candidates", candidates}});
        }

}
    Result<nlohmann::json> execute(
        const nlohmann::json& arguments,
        const std::filesystem::path& workspace)
    {
        try
        {
            if (!arguments.is_object())
                return Result<nlohmann::json>::failure(make_error("execute_shell", "validation_error", "Shell arguments must be an object"));
            const auto required = [&arguments](const char* field) -> std::string
            {
                const auto value = arguments.find(field);
                return value != arguments.end() && value->is_string() ? trim(value->get<std::string>()) : "";
            };
            const auto command = required("command");
            const auto description = required("description");
            if (command.empty() || description.empty())
                return Result<nlohmann::json>::failure(make_error("execute_shell", "validation_error", "command and description are required"));
            const auto requested = arguments.contains("shell") ? required("shell") : "auto";
            if (requested != "auto" && requested != "pwsh" && requested != "powershell"
                && requested != "cmd" && requested != "bash" && requested != "sh")
                return Result<nlohmann::json>::failure(selection_error(requested, "validation_error", "Invalid shell selection"));
#ifdef _WIN32
            if (requested == "bash" || requested == "sh")
#else
            if (requested == "pwsh" || requested == "powershell" || requested == "cmd")
#endif
                return Result<nlohmann::json>::failure(selection_error(requested, "validation_error", "Shell is not supported on this platform"));
            nlohmann::json checked = nlohmann::json::array();
            const auto search = detail::find_available_shells(command, requested);
            const auto& options = search.options;
            auto selected = options.end();
            if (requested == "auto") selected = options.begin();
            else selected = std::find_if(options.begin(), options.end(), [&](const detail::shell_spec& value) { return value.name == requested; });
            if (selected == options.end())
            {
                for (const auto& candidate : search.checked) checked.push_back(path_text(candidate));
                return Result<nlohmann::json>::failure(selection_error(requested, "dependency_error", "Shell executable not found", checked));
            }

            auto workdir = workspace;
            if (const auto custom = arguments.find("workdir"); custom != arguments.end() && custom->is_string())
            {
                const auto value = trim(custom->get<std::string>());
                if (!value.empty())
                {
                    workdir = std::filesystem::u8path(value);
                    if (workdir.is_relative()) workdir = workspace / workdir;
                }
            }
            workdir = workdir.lexically_normal();
            std::error_code code;
            if (!std::filesystem::is_directory(workdir, code) || code)
                return Result<nlohmann::json>::failure(make_error("execute_shell", "validation_error", "workdir must be an existing directory",
                    {{"path", path_text(workdir)}, {"code", code.value()}}));

            // Session owns the tool-result deadline. The native Shell always
            // waits for the child; a Session timeout cancels its tool worker.
            if (arguments.contains("timeout"))
                return Result<nlohmann::json>::failure(make_error(
                    "execute_shell", "validation_error",
                    "Shell timeout is controlled by Session tool_result_timeout_ms"));

            auto child = detail::run_native_process(selected->executable, selected->args,
                workdir, max_output_bytes * 2, selected->name == "cmd"
                    ? detail::command_line_mode::cmd_command : detail::command_line_mode::argv);
            if (child.error)
                return Result<nlohmann::json>::failure(std::move(*child.error));
            std::string raw = child.stdout_text;
            if (!child.stderr_text.empty())
            {
                if (!raw.empty()) raw += '\n';
                raw += child.stderr_text;
            }
            raw = detail::safe_utf8(raw);
            auto [tail, tail_truncated] = detail::output_tail(raw, max_output_bytes, max_output_lines);
            const bool truncated = tail_truncated || child.stdout_truncated || child.stderr_truncated;
            std::string output = truncated ? "...output truncated...\n\n" : "";
            output += tail.empty() ? "(no output)" : detail::strip_ansi(tail);
            nlohmann::json result = {
                {"title", description}, {"output", output}, {"ansiOutput", raw},
                {"metadata", {
                    {"output", output}, {"terminalOutput", raw},
                    {"exit", child.exit_code}, {"exitCode", child.exit_code},
                    {"timedOut", child.timed_out}, {"aborted", false},
                    {"description", description}, {"requestedShell", requested},
                    {"shell", selected->name}, {"executable", path_text(selected->executable)},
                    {"workdir", path_text(workdir)}, {"truncated", truncated}
                }}
            };
            return Result<nlohmann::json>::success(std::move(result));
        }
        catch (...)
        {
            return Result<nlohmann::json>::failure(current_exception_error("execute_shell"));
        }
    }
}
