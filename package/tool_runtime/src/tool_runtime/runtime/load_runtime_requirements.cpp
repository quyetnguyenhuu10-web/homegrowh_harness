#include "load_runtime_requirements.h"
#include "../platform/path_text.shared_leaf.h"
#include "../error/error.shared_leaf.h"
#include <toml++/toml.hpp>
#include <utility>

namespace tool_runtime::detail
{
namespace {
        Result<std::filesystem::path> regular_file(
            const std::filesystem::path& path,
            std::string_view operation)
        {
            std::error_code code;
            const bool regular = std::filesystem::is_regular_file(path, code);
            if (code)
                return Result<std::filesystem::path>::failure(make_system_error(
                    operation, "std::filesystem::is_regular_file", code, {{"path", path_text(path)}}));
            if (!regular)
                return Result<std::filesystem::path>::failure(make_error(
                    operation, "validation_error", "Path is not a regular file", {{"path", path_text(path)}}));
            return Result<std::filesystem::path>::success(
                path.lexically_normal());
        }

        Result<std::vector<std::string>> command_arguments(
            const toml::node* configured, const std::string& field)
        {
            std::vector<std::string> arguments;
            if (configured == nullptr)
                return Result<std::vector<std::string>>::success(std::move(arguments));
            const auto* array = configured->as_array();
            if (array == nullptr)
                return Result<std::vector<std::string>>::failure(make_error(
                    "load_runtime_requirements", "configuration_error",
                    "Executable arguments must be an array of strings", {{"field", field}}));
            for (std::size_t index = 0; index < array->size(); ++index)
            {
                const auto value = array->get(index)->value<std::string>();
                if (!value)
                    return Result<std::vector<std::string>>::failure(make_error(
                        "load_runtime_requirements", "configuration_error",
                        "Executable argument must be a string", {{"field", field}, {"index", index}}));
                arguments.push_back(*value);
            }
            return Result<std::vector<std::string>>::success(std::move(arguments));
        }

}
    Result<runtime_requirements> load_runtime_requirements(
        const std::filesystem::path& settings_path)
    {
        try
        {
            auto settings_file = regular_file(settings_path, "load_runtime_requirements");
            if (settings_file.error)
                return Result<runtime_requirements>::failure(std::move(*settings_file.error));

            toml::table settings;
            try
            {
                settings = toml::parse_file(path_text(*settings_file.value));
            }
            catch (const toml::parse_error& error)
            {
                return Result<runtime_requirements>::failure(make_error(
                    "load_runtime_requirements",
                    "configuration_error",
                    error.what(),
                    {{"path", path_text(*settings_file.value)}}));
            }

            const auto requirement = [&](const char* field) -> Result<std::filesystem::path>
            {
                auto configured = settings["runtime"][field]["path"].value<std::string>();
                if (!configured || configured->empty())
                {
                    return Result<std::filesystem::path>::failure(make_error(
                        "load_runtime_requirements",
                        "configuration_error",
                        std::string("runtime.") + field + ".path is required",
                        {{"path", path_text(*settings_file.value)},
                         {"field", std::string("runtime.") + field + ".path"}}));
                }
                std::filesystem::path path = std::filesystem::u8path(*configured);
                if (path.is_relative())
                    path = settings_file.value->parent_path() / path;
                path.make_preferred();
                auto resolved = regular_file(path, "load_runtime_requirements");
                if (resolved.error)
                {
                    resolved.error->data.push_back({
                        {"settings_path", path_text(*settings_file.value)},
                        {"field", std::string("runtime.") + field + ".path"}
                    });
                }
                return resolved;
            };

            runtime_requirements result;
            auto node = requirement("node_executable");
            if (node.error) return Result<runtime_requirements>::failure(std::move(*node.error));
            result.node_executable = std::move(*node.value);
            auto edit_file = requirement("edit_file_executable");
            if (edit_file.error) return Result<runtime_requirements>::failure(std::move(*edit_file.error));
            result.edit_file_executable.path = std::move(*edit_file.value);
            auto edit_arguments = command_arguments(
                settings["runtime"]["edit_file_executable"]["arguments"].node(),
                "runtime.edit_file_executable.arguments");
            if (edit_arguments.error)
                return Result<runtime_requirements>::failure(std::move(*edit_arguments.error));
            result.edit_file_executable.arguments = std::move(*edit_arguments.value);
            auto tool_host = requirement("tool_host");
            if (tool_host.error) return Result<runtime_requirements>::failure(std::move(*tool_host.error));
            result.tool_host = std::move(*tool_host.value);
            // Legacy native edit_file setting remains supported.
            result.native_tools.emplace("edit_file", result.edit_file_executable);
            if (const auto* native = settings["runtime"]["native_tools"].as_table())
            {
                for (const auto& [name, node] : *native)
                {
                    const auto* entry = node.as_table();
                    const auto configured = entry == nullptr || entry->get("path") == nullptr
                        ? std::optional<std::string>{}
                        : entry->get("path")->value<std::string>();
                    if (!configured || configured->empty())
                        return Result<runtime_requirements>::failure(make_error(
                            "load_runtime_requirements", "configuration_error",
                            "Native tool requires an executable path",
                            {{"tool", name.str()}, {"field", "runtime.native_tools"}}));
                    auto path = std::filesystem::u8path(*configured);
                    if (path.is_relative()) path = settings_file.value->parent_path() / path;
                    auto executable = regular_file(path, "load_runtime_requirements");
                    if (executable.error) return Result<runtime_requirements>::failure(std::move(*executable.error));
                    auto arguments = command_arguments(entry->get("arguments"),
                        "runtime.native_tools." + std::string(name.str()) + ".arguments");
                    if (arguments.error)
                        return Result<runtime_requirements>::failure(std::move(*arguments.error));
                    result.native_tools[std::string(name.str())] = executable_command{
                        std::move(*executable.value), std::move(*arguments.value)};
                }
            }
            return Result<runtime_requirements>::success(std::move(result));
        }
        catch (...)
        {
            return Result<runtime_requirements>::failure(
                current_exception_error("load_runtime_requirements"));
        }
    }

}
