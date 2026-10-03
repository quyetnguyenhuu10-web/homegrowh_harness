#pragma once
#include "registry.h"

namespace sandbox::detail
{
    // Private native cleanup primitive used by library fixtures.
    struct release_result
    {
        std::optional<Error> final_error;
        std::vector<registry_path_error> path_errors;
    };
}

namespace sandbox::detail::filesystem
{
    registry_result apply_permissions(
        const registry_request& request, registry_mode mode);
    registry_result reuse_permissions(const registry_request& request);
    release_result release_permissions(const std::filesystem::path& path);
}

