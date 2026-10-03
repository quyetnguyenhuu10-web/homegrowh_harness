#pragma once

#include <sandbox>
#include <filesystem>

namespace sessions::detail
{
    struct RuntimeRequirements
    {
        std::filesystem::path tool_runtime_executable;
        sandbox::config permissions;
        std::vector<sandbox::registry_request> registrations;
        sandbox::registry_mode registry_mode = sandbox::registry_mode::reconcile;
    };

    RuntimeRequirements load_runtime_requirements(
        const std::filesystem::path& settings_path);
}

