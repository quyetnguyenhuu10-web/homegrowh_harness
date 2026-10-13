#include "runtime_requirements.h"
#include <error/error.h>
#include <toml++/toml.hpp>
#include <algorithm>
#include <system_error>
namespace sessions_v2::detail
{
    namespace
    {
        [[noreturn]] void invalid(const std::filesystem::path& file, std::string_view field, const char* message)
        {
            throw ErrorException(Error{"sessions_v2", "load_runtimev2", "configuration_error",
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
            const std::filesystem::path& file, std::string_view field)
        {
            auto path = std::filesystem::u8path(text(node, file, field));
            if (path.is_relative()) path = file.parent_path() / path;
            path = resolved(path);
            std::error_code code;
            const bool regular = std::filesystem::is_regular_file(path, code);
            if (code) throw std::filesystem::filesystem_error("is_regular_file(runtimev2)", path, code);
            if (!regular) invalid(file, field, "An existing regular file is required");
            return path;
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
            result.tool_runtime_executable = artifact(settings["runtime"]["tool_runtime_executable"]["path"],
                result.runtime_path, "runtime.tool_runtime_executable.path");
            return result;
        }
        catch (const toml::parse_error& error)
        {
            throw ErrorException(Error{"sessions_v2", "load_runtimev2", "toml_parse_error", std::string(error.description()),
                {{{"path", runtime_path.string()}, {"line", error.source().begin.line},
                    {"column", error.source().begin.column}}}, {}});
        }
        catch (...) { throw ErrorException(exception_error("load_runtimev2", std::current_exception())); }
    }
}
