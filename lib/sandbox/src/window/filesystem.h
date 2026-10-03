#pragma once
#include <registry.h>

namespace sandbox::detail::filesystem::windows
{
    registry_result apply_permissions(
        const std::vector<registry_request>& requests, registry_mode mode);
    release_result release_permissions(const std::filesystem::path& path);
}

