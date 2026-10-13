#include "shell.h"

#include <algorithm>
#include <cctype>
#include <cstdlib>
#include <exception>
#include <filesystem>
#include <regex>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#if defined(_WIN32)
#define NOMINMAX
#include <Windows.h>
#elif defined(__linux__)
#include <unistd.h>
#endif

namespace shell
{
    namespace
    {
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

        struct shell_spec
        {
            std::string name;
            std::filesystem::path executable;
            std::vector<std::string> args;
        };

        std::string trim(std::string value)
        {
            const auto space = [](unsigned char c) { return std::isspace(c) != 0; };
            value.erase(value.begin(), std::find_if_not(value.begin(), value.end(), space));
            value.erase(std::find_if_not(value.rbegin(), value.rend(), space).base(), value.end());
            return value;
        }

        std::string environment(const char* name, std::string fallback = {})
        {
            const char* value = std::getenv(name);
            return value != nullptr && *value != '\0' ? value : fallback;
        }

        std::vector<std::filesystem::path> candidates_on_path(std::string_view name)
        {
            const std::string path = environment("PATH");
            std::vector<std::filesystem::path> result;
#ifdef _WIN32
            constexpr char separator = ';';
#else
            constexpr char separator = ':';
#endif
            std::size_t start = 0;
            while (start <= path.size())
            {
                const auto end = path.find(separator, start);
                const auto directory = path.substr(start, end == std::string::npos ? end : end - start);
                if (!directory.empty())
                    result.push_back(std::filesystem::u8path(directory) / std::filesystem::u8path(name));
                if (end == std::string::npos) break;
                start = end + 1;
            }
            return result;
        }

        bool executable_exists(const std::filesystem::path& file)
        {
            std::error_code error;
            if (!std::filesystem::is_regular_file(file, error) || error)
                return false;
#if defined(__linux__)
            return ::access(file.c_str(), X_OK) == 0;
#else
            return true;
#endif
        }

        std::vector<shell_spec> available_shells(const std::string& command,
            const std::string& requested, nlohmann::json& checked)
        {
            std::vector<shell_spec> result;
#if defined(_WIN32)
            const auto program_files = std::filesystem::u8path(environment("ProgramFiles", "C:\\Program Files"));
            const auto system_root = std::filesystem::u8path(environment("SystemRoot", "C:\\Windows"));
            const std::string script = !command.empty() && (command.front() == '"' || command.front() == '\'')
                ? "& " + command : command;
            const std::vector<std::pair<std::string, std::vector<std::filesystem::path>>> entries{
                {"pwsh", {std::filesystem::u8path("pwsh.exe"), program_files / "PowerShell" / "7" / "pwsh.exe"}},
                {"powershell", {std::filesystem::u8path("powershell.exe"), system_root / "System32" / "WindowsPowerShell" / "v1.0" / "powershell.exe"}},
                {"cmd", {std::filesystem::u8path("cmd.exe"), std::filesystem::u8path(environment("ComSpec")), system_root / "System32" / "cmd.exe"}}
            };
            for (const auto& [name, candidates] : entries)
            {
                if (requested != "auto" && requested != name) continue;
                for (const auto& candidate : candidates)
                {
                    if (candidate.empty()) continue;
                    std::vector<std::filesystem::path> locations = candidate.is_absolute()
                        ? std::vector<std::filesystem::path>{candidate}
                        : candidates_on_path(path_text(candidate));
                    for (const auto& location : locations)
                    {
                        checked.push_back(path_text(location));
                        if (!executable_exists(location)) continue;
                        std::vector<std::string> args = name == "cmd"
                            ? std::vector<std::string>{"/D", "/S", "/C", command}
                            : std::vector<std::string>{"-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script};
                        result.push_back({name, location, std::move(args)});
                        break;
                    }
                    if (!result.empty() && result.back().name == name) break;
                }
            }
#elif defined(__linux__)
            for (const auto& [name, path] : std::vector<std::pair<std::string, std::filesystem::path>>{
                {"bash", "/bin/bash"}, {"sh", "/bin/sh"}})
            {
                if (requested != "auto" && requested != name) continue;
                checked.push_back(path_text(path));
                if (executable_exists(path))
                    result.push_back({name, path, name == "bash"
                        ? std::vector<std::string>{"-lc", command}
                        : std::vector<std::string>{"-c", command}});
                else
                {
                    for (const auto& candidate : candidates_on_path(name))
                    {
                        checked.push_back(path_text(candidate));
                        if (executable_exists(candidate))
                        {
                            result.push_back({name, candidate, name == "bash"
                                ? std::vector<std::string>{"-lc", command}
                                : std::vector<std::string>{"-c", command}});
                            break;
                        }
                    }
                }
            }
#endif
            return result;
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

        // Strip only terminal escape sequences, not ordinary shell output.
        std::string strip_ansi(const std::string& input)
        {
            static const std::regex csi("\x1b\\[[0-?]*[ -/]*[@-~]");
            static const std::regex osc("\x1b\\][^\x07\x1b]*(\x07|\x1b\\\\)");
            return std::regex_replace(std::regex_replace(input, osc, ""), csi, "");
        }

        // Tool result content must be valid UTF-8 even when a legacy Windows
        // shell writes bytes in its active code page. Preserve valid UTF-8 and
        // replace malformed sequences rather than losing the entire result.
        std::string safe_utf8(std::string_view input)
        {
            std::string result;
            result.reserve(input.size());
            for (std::size_t i = 0; i < input.size();)
            {
                const auto lead = static_cast<unsigned char>(input[i]);
                const std::size_t count = lead < 0x80 ? 1
                    : (lead >= 0xc2 && lead <= 0xdf) ? 2
                    : (lead >= 0xe0 && lead <= 0xef) ? 3
                    : (lead >= 0xf0 && lead <= 0xf4) ? 4 : 0;
                bool valid = count > 0 && i + count <= input.size();
                if (valid)
                {
                    for (std::size_t j = 1; j < count; ++j)
                        valid = valid && ((static_cast<unsigned char>(input[i + j]) & 0xc0) == 0x80);
                    if (valid && count > 1)
                    {
                        const auto second = static_cast<unsigned char>(input[i + 1]);
                        if ((lead == 0xe0 && second < 0xa0) || (lead == 0xed && second >= 0xa0)
                            || (lead == 0xf0 && second < 0x90) || (lead == 0xf4 && second >= 0x90))
                            valid = false;
                    }
                }
                if (valid)
                {
                    result.append(input.substr(i, count));
                    i += count;
                }
                else
                {
                    result += "\xef\xbf\xbd";
                    ++i;
                }
            }
            return result;
        }

        std::pair<std::string, bool> output_tail(const std::string& text)
        {
            if (text.size() <= max_output_bytes && std::count(text.begin(), text.end(), '\n') < static_cast<long long>(max_output_lines))
                return {text, false};
            std::size_t start = text.size() > max_output_bytes ? text.size() - max_output_bytes : 0;
            const auto last_lines = std::count(text.begin() + static_cast<std::ptrdiff_t>(start), text.end(), '\n');
            if (last_lines >= static_cast<long long>(max_output_lines))
            {
                std::size_t remaining = max_output_lines;
                start = text.size();
                while (start > 0 && remaining > 0)
                    if (text[--start] == '\n') --remaining;
                if (start < text.size() && text[start] == '\n') ++start;
                if (text.size() - start > max_output_bytes)
                    start = text.size() - max_output_bytes;
            }
            while (start < text.size() && (static_cast<unsigned char>(text[start]) & 0xc0u) == 0x80u)
                ++start;
            return {text.substr(start), true};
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
            const auto options = available_shells(command, requested, checked);
            auto selected = options.end();
            if (requested == "auto") selected = options.begin();
            else selected = std::find_if(options.begin(), options.end(), [&](const shell_spec& value) { return value.name == requested; });
            if (selected == options.end())
                return Result<nlohmann::json>::failure(selection_error(requested, "dependency_error", "Shell executable not found", checked));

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
            raw = safe_utf8(raw);
            auto [tail, tail_truncated] = output_tail(raw);
            const bool truncated = tail_truncated || child.stdout_truncated || child.stderr_truncated;
            std::string output = truncated ? "...output truncated...\n\n" : "";
            output += tail.empty() ? "(no output)" : strip_ansi(tail);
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
