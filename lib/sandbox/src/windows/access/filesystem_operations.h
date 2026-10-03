#pragma once
#include "../../access/filesystem_access.h"

namespace sandbox::detail::filesystem::windows
{
    void apply_one(const registry_request& request, registry_mode mode, registry_result& result);
    void release_one(const std::filesystem::path& root, filesystem_access access, release_result& result);
}

