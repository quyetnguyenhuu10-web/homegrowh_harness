#pragma once
#include "acl_policy.h"

namespace sandbox::detail::filesystem::windows
{
    bool compatible_acl(const std::filesystem::path& path, PSID sid, permission access, bool directory);
    bool apply_object_acl(const std::filesystem::path& path, PSID sid, permission access, registry_mode mode);
    bool revoke_acl(const std::filesystem::path& path, PSID sid);
}

