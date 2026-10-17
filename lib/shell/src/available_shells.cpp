#include "available_shells.h"
#include <cstdlib>
#include <utility>
#if defined(__linux__)
#include <unistd.h>
#endif
namespace shell::detail {
namespace {
        std::string environment(const char* name, std::string fallback = {})
        {
            const char* value = std::getenv(name);
            return value != nullptr && *value != '\0' ? value : fallback;
        }

        std::vector<std::filesystem::path> candidates_on_path(const std::filesystem::path& name)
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
                    result.push_back(std::filesystem::u8path(directory) / name);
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

}
        shell_search find_available_shells(const std::string& command,
            const std::string& requested)
        {
            shell_search search;
            auto& result = search.options;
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
                        : candidates_on_path(candidate);
                    for (const auto& location : locations)
                    {
                        search.checked.push_back(location);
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
                search.checked.push_back(path);
                if (executable_exists(path))
                    result.push_back({name, path, name == "bash"
                        ? std::vector<std::string>{"-lc", command}
                        : std::vector<std::string>{"-c", command}});
                else
                {
                    for (const auto& candidate : candidates_on_path(std::filesystem::u8path(name)))
                    {
                        search.checked.push_back(candidate);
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
            return search;
        }

}
