#pragma once
// @shared-leaf-reason: Independent runtime configuration, executable planning and result projection
// operations share one immutable shape for process plans and results.
// @shared-leaf-alternatives: Moving these passive internal records into a Public operation would couple
// leaves to its workflow; duplicating structs would fragment their transport contract. Internal transport
// types shared by independent operations; owns no behavior.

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

struct executable_command
{
    std::filesystem::path path;
    std::vector<std::string> arguments;
};

struct runtime_requirements
{
    std::filesystem::path node_executable;
    executable_command edit_file_executable;
    std::filesystem::path tool_host;
    // Tool name -> native executable and argument prefix. Populated by [runtime.native_tools].
    std::map<std::string, executable_command> native_tools;
};
} // namespace tool_runtime
