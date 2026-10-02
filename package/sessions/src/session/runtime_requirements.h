#pragma once

#include <sandbox>
#include <filesystem>

namespace sessions::detail
{
    struct RuntimeRequirements
    {
        std::filesystem::path tool_runtime_executable;
        sandbox::config permissions;
        bool refresh = false;
    };

    RuntimeRequirements load_runtime_requirements(
        const std::filesystem::path& settings_path);
}
