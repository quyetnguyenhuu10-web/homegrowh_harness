#pragma once

#include <sandbox>

namespace sandbox
{
    struct apply_access_result
    {
        sandbox::config filesystem;
    };

    [[nodiscard]] Result<apply_access_result> apply_access(
        const std::filesystem::path& workspace_path,
        sandbox::filesystem_access access,
        bool apply,
        sandbox::registry_mode mode);
}
