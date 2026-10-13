#include "runtime_requirements.h"

#include <error/error.h>
#include <toml++/toml.hpp>

namespace sessions::detail
{
    namespace
    {
        enum class PathKind { file, directory };

        std::string path_text(const std::filesystem::path& path)
        {
            const auto text = path.u8string();
            return {reinterpret_cast<const char*>(text.data()), text.size()};
        }

        [[noreturn]] void configuration_error(
            const std::filesystem::path& settings, const std::string& field,
            const std::string& message, nlohmann::json details = nlohmann::json::object())
        {
            details["path"] = path_text(settings);
            details["field"] = "runtime." + field;
            throw ErrorException(Error{"sessions", "load_runtime_requirements",
                "configuration_error", message, {std::move(details)}, {}});
        }

        [[noreturn]] void filesystem_error(
            const char* api, const std::filesystem::path& path, const std::error_code& code)
        {
            throw ErrorException(Error{"sessions", "load_runtime_requirements",
                "system_error", code.message(),
                {{{"api", api}, {"path", path_text(path)},
                  {"code", code.value()}, {"category", code.category().name()}}}, {}});
        }

        std::filesystem::path checked_path(
            const std::filesystem::path& path, PathKind kind,
            const std::filesystem::path& settings, const std::string& field)
        {
            std::error_code code;
            const auto status = std::filesystem::status(path, code);
            if (code) filesystem_error("std::filesystem::status", path, code);
            if (kind == PathKind::file ? !std::filesystem::is_regular_file(status)
                                      : !std::filesystem::is_directory(status))
            {
                configuration_error(settings, field,
                    kind == PathKind::file ? "runtime path must be a regular file"
                                           : "runtime permission path must be a directory",
                    {{"runtime_path", path_text(path)}});
            }
            auto canonical = std::filesystem::canonical(path, code);
            if (code) filesystem_error("std::filesystem::canonical", path, code);
            return canonical;
        }

        std::filesystem::path entry_path(
            const toml::table& settings, const std::filesystem::path& settings_path,
            const std::string& field, PathKind kind)
        {
            const auto configured = settings["runtime"][field]["path"].value<std::string>();
            if (!configured || configured->empty())
                configuration_error(settings_path, field + ".path", "runtime path is required");
            std::filesystem::path path(*configured);
            if (path.is_relative()) path = settings_path.parent_path() / path;
            return checked_path(path, kind, settings_path, field + ".path");
        }

        sandbox::filesystem_access directory_permission(
            const toml::table& settings, const std::filesystem::path& settings_path,
            const std::string& field, const std::filesystem::path& directory)
        {
            const auto access = settings["runtime"][field]["access"].value<std::string>();
            if (access == "read_only") return sandbox::filesystem_access::read_only;
            if (access == "read_write") return sandbox::filesystem_access::read_write;
            configuration_error(settings_path, field + ".access",
                "runtime directory access must be read_only or read_write",
                {{"value", access ? nlohmann::json(*access) : nlohmann::json(nullptr)}});
        }

        void require_contained(
            const std::filesystem::path& path, const std::filesystem::path& directory,
            const std::filesystem::path& settings, const std::string& field)
        {
            const auto relative = path.lexically_relative(directory);
            if (!relative.empty() && *relative.begin() != "..") return;
            // Filesystem identity handles Windows path casing and aliases.
            for (auto ancestor = path; !ancestor.empty();)
            {
                std::error_code code;
                const bool same = std::filesystem::equivalent(ancestor, directory, code);
                if (code) filesystem_error("std::filesystem::equivalent", ancestor, code);
                if (same) return;
                const auto parent = ancestor.parent_path();
                if (parent == ancestor) break;
                ancestor = parent;
            }
            configuration_error(settings, field,
                "runtime artifact is outside its configured permission directory",
                {{"runtime_path", path_text(path)}, {"directory", path_text(directory)}});
        }
    }

    RuntimeRequirements load_runtime_requirements(const std::filesystem::path& settings_path)
    {
        const auto canonical_settings = checked_path(settings_path, PathKind::file, settings_path, "settings");
        toml::table settings;
        try { settings = toml::parse_file(path_text(canonical_settings)); }
        catch (const toml::parse_error& error)
        {
            configuration_error(settings_path, "settings", error.what());
        }
        const auto registry_mode = settings["runtime"]["registry_mode"].value<std::string>();
        if (!registry_mode || (*registry_mode != "refresh" && *registry_mode != "reconcile"))
            configuration_error(settings_path, "registry_mode",
                "runtime.registry_mode must be refresh or reconcile");

        const auto executable = entry_path(settings, settings_path, "executable_directory", PathKind::directory);
        const auto config = entry_path(settings, settings_path, "config_directory", PathKind::directory);
        require_contained(canonical_settings, config, settings_path, "config_directory.path");

        RuntimeRequirements result;
        result.registry_mode = *registry_mode == "refresh"
            ? sandbox::registry_mode::refresh
            : sandbox::registry_mode::reconcile;
        result.tool_runtime_executable = entry_path(settings, settings_path, "tool_runtime_executable", PathKind::file);
        require_contained(result.tool_runtime_executable, executable, settings_path, "tool_runtime_executable.path");
        for (const char* field : {"node_executable", "edit_file_executable", "tool_host"})
        {
            const auto path = entry_path(settings, settings_path, field, PathKind::file);
            require_contained(path, executable, settings_path, std::string(field) + ".path");
        }
        const auto tools = entry_path(settings, settings_path, "tool_runtime_tools", PathKind::directory);
        require_contained(tools, executable, settings_path, "tool_runtime_tools.path");

        if (const auto* native = settings["runtime"]["native_tools"].as_table())
        {
            for (const auto& [name, value] : *native)
            {
                const auto* entry = value.as_table();
                const auto executable_path = entry == nullptr || entry->get("path") == nullptr
                    ? std::optional<std::string>{}
                    : entry->get("path")->value<std::string>();
                if (!executable_path || executable_path->empty())
                    configuration_error(settings_path, std::string("native_tools.") + std::string(name.str()),
                        "Native tool executable path is required");
                const auto path = checked_path(std::filesystem::u8path(*executable_path),
                    PathKind::file, settings_path, std::string("native_tools.") + std::string(name.str()));
                require_contained(path, executable, settings_path,
                    std::string("native_tools.") + std::string(name.str()) + ".path");
            }
        }

        result.permissions.push_back({
            executable,
            directory_permission(settings, settings_path, "executable_directory", executable)});
        result.permissions.push_back({
            config,
            directory_permission(settings, settings_path, "config_directory", config)});
        return result;
    }
}
