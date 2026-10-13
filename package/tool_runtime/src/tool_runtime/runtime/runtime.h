#pragma once

#include <filesystem>
#include <cstdint>
#include <map>
#include <string>
#include <string_view>
#include <vector>

#include <nlohmann/json.hpp>
#include <tool_runtime/tool_runtime.h>

namespace tool_runtime
{
    struct process_plan
    {
        std::filesystem::path executable;
        std::vector<std::string> arguments;
        std::filesystem::path working_directory;
        std::string stdin_data;
    };

    struct process_result_view
    {
        bool started = false;
        std::int64_t exit_code = -1;
        std::optional<Error> error;
        std::string stdout_text;
        std::string stderr_text;
    };

    struct normalized_result
    {
        nlohmann::json json;
        std::string stderr_text;
    };

    struct execution_result
    {
        nlohmann::json tool_call;
        nlohmann::json result;
    };

    struct runtime_requirements
    {
        std::filesystem::path node_executable;
        std::filesystem::path edit_file_executable;
        std::filesystem::path tool_host;
        // Tool name -> native executable. Populated by [runtime.native_tools].
        std::map<std::string, std::filesystem::path> native_tools;
    };
}

namespace tool_runtime::detail
{
    Result<runtime_requirements> load_runtime_requirements(
        const std::filesystem::path& settings_path);
    Result<process_plan> dispatch_tool(
        const nlohmann::json& input,
        const runtime_requirements& requirements);
    Result<normalized_result> normalize_tool(
        const nlohmann::json& input,
        const process_result_view& result);

    execution_result execute_tool(
        const nlohmann::json& input,
        const std::filesystem::path& settings_path,
        const nlohmann::json& tool_definitions);
    execution_result execute_error(const nlohmann::json& input, Error&& error);
    execution_result execute_invalid_json(std::string_view raw);
}
