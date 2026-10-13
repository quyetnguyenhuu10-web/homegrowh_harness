#pragma once

#include <sandbox>

#include <filesystem>
#include <vector>

namespace sandbox
{
    struct access_path_error
    {
        std::filesystem::path path;
        Error error;
    };

    struct apply_access_result
    {
        sandbox::config filesystem;
        std::vector<access_path_error> path_errors;
    };

    [[nodiscard]] Result<apply_access_result> apply_access(
        const std::filesystem::path& workspace_path,
        sandbox::filesystem_access access,
        bool apply,
        sandbox::registry_mode mode,
        bool traverse_ancestors = false);
}
