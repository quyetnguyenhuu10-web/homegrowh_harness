#pragma once
#include <filesystem>
#include <optional>
#include <string>
#include <vector>
#include <tool_runtime/tool_runtime.h>
namespace tool_runtime::detail::process {
    std::optional<Error> validate_process(const std::filesystem::path& executable,
        const std::vector<std::string>& arguments,
        const std::filesystem::path& working_directory);
}
