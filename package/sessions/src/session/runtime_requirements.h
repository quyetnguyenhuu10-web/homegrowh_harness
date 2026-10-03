#pragma once

#include <sandbox>
#include <filesystem>
#include <vector>

namespace sessions::detail
{
    struct RuntimePermission
    {
        std::filesystem::path path;
        sandbox::filesystem_access access = sandbox::filesystem_access::read_only;
    };

    struct RuntimeRequirements
    {
        std::filesystem::path tool_runtime_executable;
        std::vector<RuntimePermission> permissions;
        sandbox::registry_mode registry_mode = sandbox::registry_mode::reconcile;
    };

    RuntimeRequirements load_runtime_requirements(
        const std::filesystem::path& settings_path);
}
