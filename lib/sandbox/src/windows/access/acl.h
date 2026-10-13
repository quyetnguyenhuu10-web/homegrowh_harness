#pragma once
#include "acl_policy.h"

namespace sandbox::detail::filesystem::windows
{
    [[nodiscard]] Result<bool> compatible_acl(
        const std::filesystem::path& path,
        PSID sid,
        filesystem_access access,
        bool directory);
    [[nodiscard]] Result<bool> apply_object_acl(
        const std::filesystem::path& path,
        PSID sid,
        filesystem_access access,
        registry_mode mode);
    [[nodiscard]] Result<bool> apply_traverse_acl(
        const std::filesystem::path& path,
        PSID sid,
        registry_mode mode);
    [[nodiscard]] Result<bool> compatible_traverse_acl(
        const std::filesystem::path& path,
        PSID sid);
    [[nodiscard]] Result<bool> revoke_acl(
        const std::filesystem::path& path,
        PSID sid);
}
