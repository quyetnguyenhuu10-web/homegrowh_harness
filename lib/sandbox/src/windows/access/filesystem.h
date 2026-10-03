#pragma once
#include "../../access/filesystem_access.h"

namespace sandbox::detail::filesystem::windows
{
    registry_result apply_permissions(
        const registry_request& request, registry_mode mode);
    registry_result reuse_permissions(const registry_request& request);
    release_result release_permissions(const std::filesystem::path& path);
}

