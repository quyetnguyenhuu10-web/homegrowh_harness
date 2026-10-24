#include "terminal_open.h"
#include "../error/error.shared_leaf.h"
#include "../platform/path_text.shared_leaf.h"
#include <algorithm>
#include <cctype>
#include <cstdlib>
#include <filesystem>
#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <vector>
#if defined(__linux__)
#include <unistd.h>
#endif
namespace tool_runtime::detail {
    namespace
    {
        struct interactive_shell
        {
            std::string name;
            std::filesystem::path executable;
            std::vector<std::string> arguments;
        };

        std::string environment(const char* name, std::string fallback = {})
        {
            const char* value = std::getenv(name);
            return value != nullptr && *value != '\0' ? value : fallback;
        }

        std::vector<std::filesystem::path> candidates_on_path(std::string_view name)
        {
            const std::string path = environment("PATH");
            std::vector<std::filesystem::path> result;
#if defined(_WIN32)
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

        bool executable_exists(const std::filesystem::path& path)
        {
            std::error_code error;
            if (!std::filesystem::is_regular_file(path, error) || error) return false;
#if defined(__linux__)
            return ::access(path.c_str(), X_OK) == 0;
#else
            return true;
#endif
        }

        Result<interactive_shell> select_interactive_shell(const std::string& requested)
        {
            if (requested != "auto" && requested != "pwsh" && requested != "powershell"
                && requested != "cmd" && requested != "bash" && requested != "sh")
                return Result<interactive_shell>::failure(make_error(
                    "select_shell", "validation_error", "Invalid Terminal shell selection",
                    {{"requested_shell", requested}}));
#if defined(_WIN32)
            if (requested == "bash" || requested == "sh")
#else
            if (requested == "pwsh" || requested == "powershell" || requested == "cmd")
#endif
                return Result<interactive_shell>::failure(make_error(
                    "select_shell", "validation_error", "Terminal shell is not supported on this platform",
                    {{"requested_shell", requested}}));

            nlohmann::json checked = nlohmann::json::array();
#if defined(_WIN32)
            const auto program_files = std::filesystem::u8path(environment("ProgramFiles", "C:\\Program Files"));
            const auto system_root = std::filesystem::u8path(environment("SystemRoot", "C:\\Windows"));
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
                    const auto locations = candidate.is_absolute()
                        ? std::vector<std::filesystem::path>{candidate}
                        : candidates_on_path(path_text(candidate));
                    for (const auto& location : locations)
                    {
                        checked.push_back(path_text(location));
                        if (executable_exists(location))
                            return Result<interactive_shell>::success({name, location,
                                name == "cmd" ? std::vector<std::string>{"/D", "/Q"}
                                    : std::vector<std::string>{"-NoLogo", "-NoProfile"}});
                    }
                }
            }
#else
            for (const auto& [name, path] : std::vector<std::pair<std::string, std::filesystem::path>>{
                {"bash", "/bin/bash"}, {"sh", "/bin/sh"}})
            {
                if (requested != "auto" && requested != name) continue;
                const auto locations = executable_exists(path)
                    ? std::vector<std::filesystem::path>{path}
                    : candidates_on_path(name);
                for (const auto& location : locations)
                {
                    checked.push_back(path_text(location));
                    if (executable_exists(location))
                        return Result<interactive_shell>::success({name, location,
                            name == "bash" ? std::vector<std::string>{"--noprofile", "--norc", "-i"}
                                : std::vector<std::string>{"-i"}});
                }
            }
#endif
            return Result<interactive_shell>::failure(make_error(
                "select_shell", "dependency_error", "Terminal shell executable not found",
                {{"requested_shell", requested}, {"candidates", checked}}));
        }

        Result<std::filesystem::path> native_path(
            const std::string& value,
            const std::filesystem::path& workspace,
            const char* field)
        {
            if (value.empty() || value.find('\0') != std::string::npos)
                return Result<std::filesystem::path>::failure(make_error(
                    "prepare_terminal_open", "validation_error", "Invalid executable or directory path",
                    {{"field", field}}));
            auto path = std::filesystem::u8path(value);
            if (path.is_relative()) path = workspace / path;
            path = path.lexically_normal();
            if (!path.is_absolute())
                return Result<std::filesystem::path>::failure(make_error(
                    "prepare_terminal_open", "validation_error", "Terminal path must resolve to an absolute path",
                    {{"field", field}, {"path", value}}));
            return Result<std::filesystem::path>::success(std::move(path));
        }
    }

    Result<nlohmann::json> prepare_terminal_open(
        const nlohmann::json& arguments,
        const std::filesystem::path& workspace)
    {
        try
        {
            if (!arguments.is_object() || !arguments.contains("action")
                || !arguments.at("action").is_string())
                return Result<nlohmann::json>::failure(make_error(
                    "prepare_terminal_open", "validation_error", "Terminal action is required"));

            const auto action = arguments.at("action").get<std::string>();
            // Reject the previous parameter name explicitly: ignoring it
            // would silently change a requested timed wait into an immediate result.
            if (arguments.contains("resume_after_ms"))
                return Result<nlohmann::json>::failure(make_error(
                    "prepare_terminal_open", "validation_error",
                    "resume_after_ms was renamed to yield_time_ms"));
            // Session owns the delayed tool result. The trusted plan carries
            // only a validated duration; the terminal starts immediately.
            std::optional<std::uint32_t> yield_time_ms;
            if (const auto delay = arguments.find("yield_time_ms"); delay != arguments.end())
            {
                if (action != "run"
                    || !delay->is_number_integer() || delay->get<std::int64_t>() < 0
                    || delay->get<std::int64_t>() > 300000)
                    return Result<nlohmann::json>::failure(make_error(
                        "prepare_terminal_open", "validation_error",
                        "yield_time_ms is only valid for TerminalRun and must be an integer from 0 to 300000"));
                yield_time_ms = delay->get<std::uint32_t>();
            }
            const auto dimensions = [&](const char* field, int fallback) -> Result<int>
            {
                if (!arguments.contains(field)) return Result<int>::success(int(fallback));
                const auto& value = arguments.at(field);
                if (!value.is_number_integer() || value.get<std::int64_t>() < 1
                    || value.get<std::int64_t>() > 32767)
                    return Result<int>::failure(make_error("prepare_terminal_open", "validation_error",
                        "Terminal dimensions must be integers between 1 and 32767", {{"field", field}}));
                return Result<int>::success(value.get<int>());
            };
            if (arguments.contains("enter") || arguments.contains("ctrlC"))
                return Result<nlohmann::json>::failure(make_error(
                    "prepare_terminal_open", "validation_error", "Legacy Terminal input options are unsupported"));
            if (action == "open")
                return Result<nlohmann::json>::failure(make_error(
                    "prepare_terminal_open", "validation_error", "Terminal.open has been replaced by Terminal.run"));
            if (arguments.contains("stopBefore") || arguments.contains("command"))
                return Result<nlohmann::json>::failure(make_error(
                    "prepare_terminal_open", "validation_error", "Use TerminalRun.commands instead of command/stopBefore"));
            if (action != "run" && arguments.contains("pty"))
                return Result<nlohmann::json>::failure(make_error(
                    "prepare_terminal_open", "validation_error", "pty is only valid for Terminal.run"));
            if (action == "list")
            {
                if (arguments.size() != 1)
                    return Result<nlohmann::json>::failure(make_error(
                        "prepare_terminal_open", "validation_error",
                        "Terminal.list does not accept arguments; conversation scope comes from the Session owner"));
                return Result<nlohmann::json>::success({{"operation", "terminal_list"}});
            }
            if (action != "run")
            {
                if (action != "input" && action != "manager" && action != "status"
                    && action != "resize" && action != "kill" && action != "close")
                    return Result<nlohmann::json>::failure(make_error(
                        "prepare_terminal_open", "validation_error", "Unsupported Terminal action"));
                if (action == "manager") {
                    if (arguments.size() > 2 || (arguments.size() == 2
                        && !arguments.contains("terminalId") && !arguments.contains("terminalIds"))
                        || (arguments.contains("terminalId") && arguments.contains("terminalIds")))
                        return Result<nlohmann::json>::failure(make_error(
                            "prepare_terminal_open", "validation_error",
                            "TerminalManager accepts terminalId OR terminalIds, or neither for all"));
                    const auto valid_id = [](const nlohmann::json& id) {
                        if (!id.is_string()) return false;
                        const auto& value = id.get_ref<const std::string&>();
                        return value.size() >= 8 && value.size() <= 100
                            && std::all_of(value.begin(), value.end(), [](unsigned char c) {
                                return std::isalnum(c) || c == '-' || c == '_';
                            });
                    };
                    nlohmann::json plan{{"operation", "terminal_manager"}};
                    if (arguments.contains("terminalId")) {
                        if (!valid_id(arguments.at("terminalId")))
                            return Result<nlohmann::json>::failure(make_error(
                                "prepare_terminal_open", "validation_error", "Invalid terminalId"));
                        plan["terminalId"] = arguments.at("terminalId");
                    } else if (arguments.contains("terminalIds")) {
                        const auto& ids = arguments.at("terminalIds");
                        if (!ids.is_array() || ids.empty() || ids.size() > 64)
                            return Result<nlohmann::json>::failure(make_error(
                                "prepare_terminal_open", "validation_error", "TerminalManager requires 1 to 64 terminalIds"));
                        std::set<std::string> unique;
                        for (const auto& id : ids) {
                            if (!valid_id(id) || !unique.insert(id.get<std::string>()).second)
                                return Result<nlohmann::json>::failure(make_error(
                                    "prepare_terminal_open", "validation_error", "Invalid or duplicate terminal ID"));
                        }
                        plan["terminalIds"] = ids;
                    }
                    return Result<nlohmann::json>::success(std::move(plan));
                }
                if (!arguments.contains("terminalId") || !arguments.at("terminalId").is_string())
                    return Result<nlohmann::json>::failure(make_error(
                        "prepare_terminal_open", "validation_error", "terminalId is required"));
                const std::string& id = arguments.at("terminalId").get_ref<const std::string&>();
                if (id.size() < 8 || id.size() > 100 || !std::all_of(id.begin(), id.end(),
                    [](unsigned char c) { return std::isalnum(c) || c == '-' || c == '_'; }))
                    return Result<nlohmann::json>::failure(make_error(
                        "prepare_terminal_open", "validation_error", "Invalid terminalId"));
                nlohmann::json plan{{"operation", "terminal_command"}, {"action", action}, {"terminalId", id}};
                if (action == "input")
                {
                    if (arguments.size() != 4 || !arguments.contains("commandId")
                        || !arguments.at("commandId").is_number_unsigned() && !arguments.at("commandId").is_number_integer()
                        || !arguments.contains("text") || !arguments.at("text").is_string())
                        return Result<nlohmann::json>::failure(make_error(
                            "prepare_terminal_open", "validation_error",
                            "TerminalInput requires terminalId, positive commandId and nonempty text"));
                    const auto command_id = arguments.at("commandId").get<std::int64_t>();
                    const auto& text = arguments.at("text").get_ref<const std::string&>();
                    if (command_id <= 0 || text.empty() || text.size() > 65536)
                        return Result<nlohmann::json>::failure(make_error(
                            "prepare_terminal_open", "validation_error",
                            "TerminalInput requires positive commandId and 1..65536 UTF-8 bytes"));
                    plan["commandId"] = command_id;
                    plan["bytes"] = nlohmann::json::array();
                    for (unsigned char byte : text) plan["bytes"].push_back(byte);
                }
                if (action == "resize")
                {
                    if (!arguments.contains("columns") || !arguments.contains("rows"))
                        return Result<nlohmann::json>::failure(make_error(
                            "prepare_terminal_open", "validation_error", "resize requires columns and rows"));
                    auto columns = dimensions("columns", 120);
                    if (columns.error) return Result<nlohmann::json>::failure(std::move(*columns.error));
                    auto rows = dimensions("rows", 30);
                    if (rows.error) return Result<nlohmann::json>::failure(std::move(*rows.error));
                    plan["columns"] = *columns.value;
                    plan["rows"] = *rows.value;
                }
                if (yield_time_ms) plan["yield_time_ms"] = *yield_time_ms;
                return Result<nlohmann::json>::success(std::move(plan));
            }
            // The model may override the shell argv but cannot select the executable.
            if (arguments.contains("executable") || arguments.contains("arguments"))
                return Result<nlohmann::json>::failure(make_error(
                    "prepare_terminal_open", "validation_error", "Terminal.run does not accept executable or arguments; use argv for optional shell arguments"));
            if (!arguments.contains("commands") || !arguments.at("commands").is_array()
                || arguments.at("commands").empty() || arguments.at("commands").size() > 32)
                return Result<nlohmann::json>::failure(make_error(
                    "prepare_terminal_open", "validation_error", "TerminalRun requires commands array with 1..32 elements"));
            for (const auto& command : arguments.at("commands"))
                if (!command.is_string() || command.get_ref<const std::string&>().empty()
                    || command.get_ref<const std::string&>().find('\0') != std::string::npos)
                    return Result<nlohmann::json>::failure(make_error(
                        "prepare_terminal_open", "validation_error", "TerminalRun commands must be nonempty strings without NUL"));
            for (auto it = arguments.begin(); it != arguments.end(); ++it)
                if (it.key() != "action" && it.key() != "terminalId" && it.key() != "commands"
                    && it.key() != "shell" && it.key() != "argv" && it.key() != "workdir"
                    && it.key() != "pty" && it.key() != "yield_time_ms")
                    return Result<nlohmann::json>::failure(make_error(
                        "prepare_terminal_open", "validation_error", "Unknown TerminalRun argument",
                        {{"field", it.key()}}));
            if (arguments.contains("terminalId")) {
                if (!arguments.at("terminalId").is_string())
                    return Result<nlohmann::json>::failure(make_error(
                        "prepare_terminal_open", "validation_error", "Invalid terminalId"));
                const auto& id = arguments.at("terminalId").get_ref<const std::string&>();
                if (id.size() < 8 || id.size() > 100 || !std::all_of(id.begin(), id.end(),
                    [](unsigned char c) { return std::isalnum(c) || c == '-' || c == '_'; }))
                    return Result<nlohmann::json>::failure(make_error(
                        "prepare_terminal_open", "validation_error", "Invalid terminalId"));
                if (arguments.contains("shell") || arguments.contains("argv")
                    || arguments.contains("workdir") || arguments.contains("pty"))
                    return Result<nlohmann::json>::failure(make_error(
                        "prepare_terminal_open", "validation_error",
                        "Reusing terminalId must inherit its shell, workdir and pty"));
                nlohmann::json plan{{"operation", "terminal_run"}, {"terminalId", id},
                    {"commands", arguments.at("commands")}};
                if (yield_time_ms) plan["yield_time_ms"] = *yield_time_ms;
                return Result<nlohmann::json>::success(std::move(plan));
            }
            const auto pty_option = arguments.find("pty");
            if (pty_option != arguments.end() && !pty_option->is_boolean())
                return Result<nlohmann::json>::failure(make_error(
                    "prepare_terminal_open", "validation_error", "Terminal pty must be a boolean"));
            const bool pty = pty_option == arguments.end() || pty_option->get<bool>();
            const auto shell_value = arguments.value("shell", nlohmann::json("auto"));
            if (!shell_value.is_string())
                return Result<nlohmann::json>::failure(make_error(
                    "prepare_terminal_open", "validation_error", "Terminal shell must be a string"));
            auto selected = select_interactive_shell(shell_value.get<std::string>());
            if (selected.error) return Result<nlohmann::json>::failure(std::move(*selected.error));

            // Omitted argv keeps the selected shell's interactive defaults.
            // An explicitly supplied array, including [], replaces those defaults.
            if (const auto supplied = arguments.find("argv"); supplied != arguments.end())
            {
                if (!supplied->is_array())
                    return Result<nlohmann::json>::failure(make_error(
                        "prepare_terminal_open", "validation_error", "Terminal argv must be an array of strings"));
                std::vector<std::string> argv;
                argv.reserve(supplied->size());
                for (const auto& item : *supplied)
                {
                    if (!item.is_string() || item.get_ref<const std::string&>().find('\0') != std::string::npos)
                        return Result<nlohmann::json>::failure(make_error(
                            "prepare_terminal_open", "validation_error", "Terminal argv must contain strings without NUL"));
                    argv.push_back(item.get<std::string>());
                }
                selected.value->arguments = std::move(argv);
            }

            const std::string directory = arguments.contains("workdir")
                ? arguments.at("workdir").get<std::string>() : path_text(workspace);
            auto workdir = native_path(directory, workspace, "workdir");
            if (workdir.error) return Result<nlohmann::json>::failure(std::move(*workdir.error));

            std::error_code error;
            if (!std::filesystem::is_directory(*workdir.value, error))
                return Result<nlohmann::json>::failure(make_error(
                    "prepare_terminal_open", "validation_error", "Working directory does not exist",
                    {{"path", path_text(*workdir.value)}, {"code", error.value()}}));

            nlohmann::json plan = {
                {"operation", "terminal_run"}, {"commands", arguments.at("commands")},
                {"executable", path_text(selected.value->executable)},
                {"arguments", std::move(selected.value->arguments)},
                {"shell", selected.value->name},
                {"pty", pty},
                {"working_directory", path_text(*workdir.value)},
                {"columns", 120}, {"rows", 30}
            };
            if (yield_time_ms) plan["yield_time_ms"] = *yield_time_ms;
            return Result<nlohmann::json>::success(std::move(plan));
        }
        catch (...)
        {
            return Result<nlohmann::json>::failure(current_exception_error("prepare_terminal_open"));
        }
    }
}
