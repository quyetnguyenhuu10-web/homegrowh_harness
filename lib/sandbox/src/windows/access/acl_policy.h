#pragma once
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <Windows.h>
#include "../../access/registry.h"

namespace sandbox::detail::filesystem::windows
{
    struct capability_ace
    {
        PSID sid;
        ACCESS_MASK mask;
        BYTE flags;
        bool deny;
        bool basic;
    };

    [[nodiscard]] Result<std::optional<capability_ace>> read_capability_ace(
        const std::filesystem::path& path,
        void* raw);
    [[nodiscard]] Result<ACCESS_MASK> requested_access(
        filesystem_access access,
        bool directory);
    [[nodiscard]] Result<bool> matches_capability_acl(
        const std::filesystem::path& path,
        PACL dacl,
        PSID sid,
        filesystem_access access,
        bool directory);
}