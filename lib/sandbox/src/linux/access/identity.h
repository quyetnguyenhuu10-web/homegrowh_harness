#pragma once

#include "../../access/registry.h"

#include <filesystem>
#include <string>
#include <string_view>

namespace sandbox::detail::filesystem::linux
{
    inline constexpr std::string_view capability_signature = "HomegrowphHarness";

    [[nodiscard]] Result<std::filesystem::path> canonical_existing_path(
        const std::filesystem::path& input);
    [[nodiscard]] Result<std::string_view> permission_name(filesystem_access value);
    [[nodiscard]] Result<std::wstring> policy_identity(
        const std::filesystem::path& canonical_path,
        filesystem_access access);
}