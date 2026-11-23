#include "runtime_requirements.h"
#include <native/error.shared_leaf.h>
#include <toml++/toml.hpp>
#include <algorithm>
#include <system_error>
#include <Windows.h>
namespace tool_dispatcher::native
{
    namespace
    {
        [[noreturn]] void invalid(const std::filesystem::path& file, std::string_view field, const char* message)
        {
            throw ErrorException(Error{"tool_dispatcher", "load_runtimev2", "configuration_error",
                message, {{{"path", file.string()}, {"field", field}}}, {}});
        }
        std::string text(const toml::node_view<const toml::node>& node,
            const std::filesystem::path& file, std::string_view field)
        {
            const auto value = node.value<std::string>();
            if (!value || value->empty()) invalid(file, field, "A nonempty string is required");
            return *value;
        }
        std::filesystem::path resolved(const std::filesystem::path& path)
        {
            std::error_code code;
            auto result = std::filesystem::canonical(path, code);
            if (code) throw std::filesystem::filesystem_error("canonical(runtimev2)", path, code);
            return result;
        }
        std::filesystem::path artifact(const toml::node_view<const toml::node>& node,
            const std::filesystem::path& file, std::string_view field,
            bool allow_multicall = false)
        {
            auto path = std::filesystem::u8path(text(node, file, field));
            if (path.is_relative()) path = file.parent_path() / path;
            // Path-only runtimev2.toml is still valid when only the multi-call
            // image is deployed. Do not require legacy standalone binaries.
            const auto legacy_tool = field == "runtime.tool_runtime_executable.path"
                && _wcsicmp(path.filename().c_str(), L"tool_runtime.exe") == 0;
            const auto legacy_terminal = field == "runtime.terminal_runtime_executable.path"
                && _wcsicmp(path.filename().c_str(), L"terminal_runtime_v2.exe") == 0;
            if (allow_multicall && (legacy_tool || legacy_terminal)) {
                const auto combined = path.parent_path() / L"homegrowth_harness.exe";
                std::error_code exists_error;
                if (std::filesystem::is_regular_file(combined, exists_error) && !exists_error)
                    return resolved(combined);
            }
            path = resolved(path);
            std::error_code code;
            const bool regular = std::filesystem::is_regular_file(path, code);
            if (code) throw std::filesystem::filesystem_error("is_regular_file(runtimev2)", path, code);
            if (!regular) invalid(file, field, "An existing regular file is required");
            return path;
        }
        NativeExecutable native_executable(const toml::node_view<const toml::node>& node,
            const std::filesystem::path& file, std::string_view field)
        {
            if (!node.as_table()) invalid(file, field, "Executable must be a table with path and optional arguments");
            for (const auto& [key, entry] : *node.as_table())
                if (key != "path" && key != "arguments")
                    invalid(file, field, "Unknown executable field");
            NativeExecutable executable;
            const auto path_field = std::string(field) + ".path";
            if (const auto arguments = node["arguments"]) {
                const auto array = arguments.as_array();
                if (!array) invalid(file, field, "Executable arguments must be a string array");
                for (const auto& entry : *array) {
                    auto value = entry.value<std::string>();
                    if (!value || value->find('\0') != std::string::npos)
                        invalid(file, field, "Executable arguments must contain only strings without NUL");
                    executable.arguments.push_back(std::move(*value));
                }
            }
            executable.path = artifact(node["path"], file, path_field,
                executable.arguments.empty());
            return executable;
        }
        bool filename_is(const std::filesystem::path& path, std::wstring_view name)
        {
            return _wcsicmp(path.filename().c_str(), std::wstring(name).c_str()) == 0;
        }
        // Preserve arbitrary legacy executables, but migrate known native V2
        // roles to the sibling multi-call image when it is deployed. A missing
        // aggregate never makes an old path-only configuration unusable.
        NativeExecutable prefer_multicall(NativeExecutable executable, std::wstring_view legacy,
            std::string_view role)
        {
            if (!executable.arguments.empty()) return executable;
            if (filename_is(executable.path, L"homegrowth_harness.exe")) {
                executable.arguments = {"--", std::string(role)};
                return executable;
            }
            if (!filename_is(executable.path, legacy)) return executable;
            const auto combined = executable.path.parent_path() / L"homegrowth_harness.exe";
            std::error_code error;
            if (!std::filesystem::is_regular_file(combined, error) || error) return executable;
            executable.path = resolved(combined);
            executable.arguments = {"--", std::string(role)};
            return executable;
        }
    }
    RuntimeRequirements load_runtime_requirements(const std::filesystem::path& runtime_path)
    {
        try
        {
            RuntimeRequirements result;
            result.runtime_path = resolved(runtime_path);
            const auto settings = toml::parse_file(result.runtime_path.string());
            if (settings["version"].value<std::int64_t>() != 2)
                invalid(result.runtime_path, "version", "runtimev2 version must be 2");
            const auto permissions = settings["permissions"].as_table();
            if (!permissions || !permissions->contains("read_execute_roots"))
                invalid(result.runtime_path, "permissions.read_execute_roots", "Read/execute roots are required");
            for (const auto& [key, entry] : *permissions)
                if (key != "read_execute_roots" && key != "network_access")
                    invalid(result.runtime_path, key.str(), "Unknown permissions field");
            const auto field = "permissions.network_access";
            const auto allowed = settings["permissions"]["network_access"].as_array();
            if (!allowed || allowed->empty())
                invalid(result.runtime_path, field, "At least one allowed network access value is required");
            for (const auto& item : *allowed)
            {
                const auto value = item.value<std::string>();
                if (!value) invalid(result.runtime_path, field, "Network access options must be strings");
                account_sandbox::network_access mode;
                if (*value == "none") mode = account_sandbox::network_access::none;
                else if (*value == "internet_client") mode = account_sandbox::network_access::internet_client;
                else invalid(result.runtime_path, field, "Network access must be none or internet_client");
                if (std::find(result.allowed_network_access.begin(), result.allowed_network_access.end(), mode)
                    != result.allowed_network_access.end())
                    invalid(result.runtime_path, field, "Duplicate network access option");
                result.allowed_network_access.push_back(mode);
            }
            const auto roots = settings["permissions"]["read_execute_roots"].as_array();
            if (!roots || roots->empty()) invalid(result.runtime_path, "permissions.read_execute_roots",
                "At least one explicit absolute read/execute root is required");
            for (const auto& entry : *roots)
            {
                const auto value = entry.value<std::string>();
                if (!value || value->empty()) invalid(result.runtime_path, "permissions.read_execute_roots",
                    "Read/execute roots must be nonempty strings");
                auto path = std::filesystem::u8path(*value);
                if (!path.is_absolute()) invalid(result.runtime_path, "permissions.read_execute_roots",
                    "Read/execute roots must be absolute");
                path = resolved(path);
                if (std::find(result.read_execute_roots.begin(), result.read_execute_roots.end(), path)
                    == result.read_execute_roots.end()) result.read_execute_roots.push_back(std::move(path));
            }
            for (const auto field : {"registry_mode", "executable_directory", "config_directory",
                "filesystem_access", "network_access", "apply", "traverse_ancestors"})
                if (settings["runtime"].as_table() && settings["runtime"].as_table()->contains(field))
                    invalid(result.runtime_path, field, "Legacy runtime permission fields are not supported");
            if (settings.contains("sandbox"))
                invalid(result.runtime_path, "sandbox", "Account/runner/ACL setup is not part of native Session V2");
            const auto tool = prefer_multicall(native_executable(
                settings["runtime"]["tool_runtime_executable"], result.runtime_path,
                "runtime.tool_runtime_executable"), L"tool_runtime.exe", "tool_runtime");
            result.tool_runtime_executable = tool.path;
            result.tool_runtime_arguments = tool.arguments;
            if (settings["runtime"]["terminal_runtime_executable"]) {
                result.terminal_runtime = prefer_multicall(native_executable(
                    settings["runtime"]["terminal_runtime_executable"], result.runtime_path,
                    "runtime.terminal_runtime_executable"), L"terminal_runtime_v2.exe", "terminal_runtime_v2");
            } else {
                const auto combined = result.tool_runtime_executable.parent_path() / L"homegrowth_harness.exe";
                std::error_code error;
                if (std::filesystem::is_regular_file(combined, error) && !error) {
                    result.terminal_runtime = {resolved(combined), {"--", "terminal_runtime_v2"}};
                } else {
                    // Preserve the original standalone placement beside the
                    // running Session executable, NOT beside a custom tool
                    // worker install. Do not require it for tool-only sessions.
                    std::wstring running(32768, L'\0');
                    const auto length = GetModuleFileNameW(nullptr, running.data(),
                        static_cast<DWORD>(running.size()));
                    if (!length || length == running.size())
                        throw ErrorException(Error{"tool_dispatcher", "GetModuleFileNameW", "system_error",
                            "Cannot locate the Session executable for legacy terminal runtime",
                            {{{"api", "GetModuleFileNameW"}, {"code", GetLastError()},
                              {"category", "win32"}}}, {}});
                    running.resize(length);
                    result.terminal_runtime = {std::filesystem::path(running).parent_path()
                        / L"terminal_runtime_v2.exe", {}};
                }
            }
            // Explicit override is optional; the normal multi-call route uses
            // the same trusted image for ConPTY and the sandbox checks location.
            if (settings["runtime"]["native_terminal_launcher_executable"])
            {
                auto launcher = native_executable(
                    settings["runtime"]["native_terminal_launcher_executable"], result.runtime_path,
                    "runtime.native_terminal_launcher_executable");
                if (!launcher.arguments.empty())
                    invalid(result.runtime_path, "runtime.native_terminal_launcher_executable.arguments",
                        "Native launcher arguments are reserved for the private entrypoint");
                result.terminal_launcher_executable = std::move(launcher.path);
            }
            else if (filename_is(result.tool_runtime_executable, L"homegrowth_harness.exe"))
                result.terminal_launcher_executable = result.tool_runtime_executable;
            else if (filename_is(result.terminal_runtime.path, L"homegrowth_harness.exe"))
                result.terminal_launcher_executable = result.terminal_runtime.path;
            return result;
        }
        catch (const toml::parse_error& error)
        {
            throw ErrorException(Error{"tool_dispatcher", "load_runtimev2", "toml_parse_error", std::string(error.description()),
                {{{"path", runtime_path.string()}, {"line", error.source().begin.line},
                    {"column", error.source().begin.column}}}, {}});
        }
        catch (...) { throw ErrorException(exception_error("load_runtimev2", std::current_exception())); }
    }
}
